"use server";

import bcrypt from "bcryptjs";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { SignJWT, jwtVerify } from "jose";
import { prisma } from "@/lib/db";
import { createSession, destroySession, requireUser } from "@/lib/auth";
import { sendMail } from "@/lib/mail";
import { getSettings } from "@/lib/settings";

export type FormState = { error?: string; ok?: string } | undefined;

const safeNext = (n: FormDataEntryValue | null) => {
  const s = typeof n === "string" ? n : "";
  return s.startsWith("/") && !s.startsWith("//") ? s : "/";
};


const authAttempts = new Map<string, { count: number; until: number }>();

async function clientIp(): Promise<string> {
  const h = await headers();
  const real = h.get("x-real-ip")?.trim();
  if (real) return real.slice(0, 64);
  const xff = h.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((x) => x.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1].slice(0, 64);
  }
  return "local";
}

function isRateLimited(key: string, max: number): boolean {
  const now = Date.now();
  const e = authAttempts.get(key);
  if (!e) return false;
  if (e.until <= now) { authAttempts.delete(key); return false; }
  return e.count >= max;
}

function recordAttempt(key: string, windowMs: number) {
  const now = Date.now();
  if (authAttempts.size > 2000) {
    for (const [k, v] of authAttempts) if (v.until <= now) authAttempts.delete(k);
  }
  const e = authAttempts.get(key);
  if (!e || e.until <= now) authAttempts.set(key, { count: 1, until: now + windowMs });
  else e.count += 1;
}

export async function loginAction(_: FormState, fd: FormData): Promise<FormState> {
  const key = `login:${await clientIp()}`;
  if (isRateLimited(key, 10)) return { error: "Too many login attempts. Please try again in 10 minutes." };
  const email = String(fd.get("email") ?? "").trim().toLowerCase();
  const password = String(fd.get("password") ?? "");
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    recordAttempt(key, 10 * 60 * 1000);
    return { error: "Invalid email or password" };
  }
  if (user.blocked) return { error: "Your account has been suspended. Please contact support." };
  authAttempts.delete(key);
  await createSession(user.id);
  const next = safeNext(fd.get("next"));
  redirect(next === "/" && user.role === "ADMIN" ? "/admin" : next);
}

import { REFERRAL_BONUS, newReferralCode } from "@/lib/referral";

const signupSchema = z.object({
  name: z.string().trim().min(2, "Please enter your full name"),
  email: z.string().trim().toLowerCase().email("Enter a valid email"),
  phone: z.string().trim().regex(/^[+]?[0-9 ]{10,15}$/, "Enter a valid mobile number"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  ref: z.string().trim().toUpperCase().max(20).optional(),
});

export async function signupAction(_: FormState, fd: FormData): Promise<FormState> {
  const sKey = `signup:${await clientIp()}`;
  if (isRateLimited(sKey, 5)) return { error: "Too many signup attempts. Please try again later." };
  recordAttempt(sKey, 15 * 60 * 1000);
  const p = signupSchema.safeParse(Object.fromEntries(fd));
  if (!p.success) return { error: p.error.issues[0].message };
  if (await prisma.user.findUnique({ where: { email: p.data.email } })) return { error: "An account with this email already exists. Please login." };
  const referrer = p.data.ref ? await prisma.user.findUnique({ where: { referralCode: p.data.ref } }) : null;
  if (p.data.ref && !referrer) return { error: "This referral code is not valid" };
  const user = await prisma.$transaction(async (tx) => {
    const u = await tx.user.create({
      data: {
        name: p.data.name,
        email: p.data.email,
        phone: p.data.phone,
        passwordHash: await bcrypt.hash(p.data.password, 10),
        referralCode: await newReferralCode(p.data.name),
        referredById: referrer?.id,
        walletBalance: referrer ? REFERRAL_BONUS : 0,
      },
    });
    if (referrer) await tx.walletTxn.create({ data: { userId: u.id, amount: REFERRAL_BONUS, kind: "REFERRAL", note: `Welcome bonus — referred by ${referrer.name}` } });
    return u;
  });
  await createSession(user.id);
  redirect(safeNext(fd.get("next")));
}

export async function logoutAction() {
  await destroySession();
  redirect("/");
}

const resetSecret = () => new TextEncoder().encode((process.env.AUTH_SECRET || "dev-insecure-secret") + ":reset");

export async function forgotAction(_: FormState, fd: FormData): Promise<FormState> {
  const email = String(fd.get("email") ?? "").trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });
  const s = await getSettings();
  if (user) {
    const token = await new SignJWT({ sub: user.id, h: user.passwordHash.slice(-12) })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h")
      .sign(resetSecret());
    const url = `${process.env.SITE_URL || "http://localhost:3000"}/reset-password?token=${token}`;
    const sent = await sendMail(email, `${s.siteName} password reset`, `<p>Hi ${user.name},</p><p>Click below to reset your password (valid for 1 hour):</p><p><a href="${url}">${url}</a></p>`);
    if (!sent) return { error: `Email service is not configured yet. Please contact ${s.supportEmail} / ${s.supportPhone} to reset your password.` };
  }
  return { ok: "If an account exists for this email, a reset link has been sent." };
}

export async function resetAction(_: FormState, fd: FormData): Promise<FormState> {
  const token = String(fd.get("token") ?? "");
  const password = String(fd.get("password") ?? "");
  if (password.length < 6) return { error: "Password must be at least 6 characters" };
  try {
    const { payload } = await jwtVerify(token, resetSecret());
    const user = await prisma.user.findUnique({ where: { id: String(payload.sub) } });
    if (!user || user.passwordHash.slice(-12) !== payload.h) return { error: "This reset link has already been used" };
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await bcrypt.hash(password, 10) } });
  } catch {
    return { error: "Reset link is invalid or expired" };
  }
  redirect("/login?reset=1");
}

export async function updateProfileAction(_: FormState, fd: FormData): Promise<FormState> {
  const u = await requireUser("/account");
  const name = String(fd.get("name") ?? "").trim();
  const phone = String(fd.get("phone") ?? "").trim();
  if (name.length < 2) return { error: "Please enter your name" };
  await prisma.user.update({ where: { id: u.id }, data: { name, phone: phone || null } });
  revalidatePath("/account");
  return { ok: "Profile updated" };
}

export async function changePasswordAction(_: FormState, fd: FormData): Promise<FormState> {
  const u = await requireUser("/account");
  const current = String(fd.get("current") ?? "");
  const next = String(fd.get("password") ?? "");
  if (!(await bcrypt.compare(current, u.passwordHash))) return { error: "Current password is incorrect" };
  if (next.length < 6) return { error: "New password must be at least 6 characters" };
  await prisma.user.update({ where: { id: u.id }, data: { passwordHash: await bcrypt.hash(next, 10) } });
  return { ok: "Password changed" };
}

export async function addTravellerAction(fd: FormData) {
  const u = await requireUser("/account");
  const name = String(fd.get("name") ?? "").trim();
  const age = Number(fd.get("age"));
  const gender = String(fd.get("gender") ?? "Male");
  if (name.length < 2 || !(age > 0 && age < 120)) return;
  await prisma.savedTraveller.create({ data: { userId: u.id, name, age, gender } });
  revalidatePath("/account");
}

export async function removeTravellerAction(fd: FormData) {
  const u = await requireUser("/account");
  await prisma.savedTraveller.deleteMany({ where: { id: String(fd.get("id")), userId: u.id } });
  revalidatePath("/account");
}
