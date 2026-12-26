"use client";

import { FormEvent, useEffect, useState } from "react";
import { CheckCircle2, Clock, GraduationCap, X } from "lucide-react";
import { I18N, Lang } from "@/lib/i18n";

export interface VerifiedStudentInfo {
  fullName: string;
  university: string;
  universityEmail: string;
  studentIdCode: string;
  dormRoom: string;
  status?: "pending" | "verified" | "rejected";
}

interface StudentVerifyModalProps {
  lang: Lang;
  open: boolean;
  current: VerifiedStudentInfo | null;
  onClose: () => void;
  onVerify: (info: VerifiedStudentInfo) => void;
}

export function StudentVerifyModal({
  lang,
  open,
  current,
  onClose,
  onVerify,
}: StudentVerifyModalProps) {
  const t = I18N[lang].verifyModal;
  const [fullName, setFullName] = useState(current?.fullName ?? "");
  const [university, setUniversity] = useState(current?.university ?? "");
  const [universityEmail, setUniversityEmail] = useState(current?.universityEmail ?? "");
  const [studentIdCode, setStudentIdCode] = useState(current?.studentIdCode ?? "");
  const [dormRoom, setDormRoom] = useState(current?.dormRoom ?? "");

  useEffect(() => {
    if (open && current) {
      setFullName(current.fullName);
      setUniversity(current.university);
      setUniversityEmail(current.universityEmail);
      setStudentIdCode(current.studentIdCode);
      setDormRoom(current.dormRoom);
    }
  }, [open, current]);

  if (!open) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!studentIdCode.trim() || !university.trim()) return;
    onVerify({
      fullName: fullName.trim(),
      university: university.trim(),
      universityEmail: universityEmail.trim(),
      studentIdCode: studentIdCode.trim().toUpperCase(),
      dormRoom: dormRoom.trim(),
      status: "pending",
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2 text-emerald-400">
            <GraduationCap className="h-5 w-5" />
            <h3 className="text-base font-bold text-white">{t.title}</h3>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mb-3 text-xs text-slate-400">
          <span>
            {lang === "uz"
              ? "Student ID raqamingiz yuborilgandan so'ng administrator tomonidan tekshiriladi. Har bir ID faqat bitta akkauntga bog'lanadi."
              : "Submitted Student IDs are reviewed manually by an administrator. Each ID can only be linked to one account."}
          </span>
        </p>

        {current?.status && (
          <div
            className={`mb-3 inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold ${
              current.status === "verified"
                ? "bg-emerald-500/15 text-emerald-300"
                : current.status === "rejected"
                ? "bg-rose-500/15 text-rose-300"
                : "bg-amber-500/15 text-amber-300"
            }`}
          >
            {current.status === "verified" ? (
              <CheckCircle2 className="h-3.5 w-3.5" />
            ) : (
              <Clock className="h-3.5 w-3.5" />
            )}
            <span>
              {current.status === "verified"
                ? lang === "uz"
                  ? "Holat: Tasdiqlangan"
                  : "Status: Verified"
                : current.status === "rejected"
                ? lang === "uz"
                  ? "Holat: Rad etilgan"
                  : "Status: Rejected"
                : lang === "uz"
                ? "Holat: Admin tekshiruvida (Pending)"
                : "Status: Pending Admin Review"}
            </span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3 text-xs">
          <div>
            <label className="mb-1 block text-slate-300">{t.fullName}</label>
            <input
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder={lang === "uz" ? "Ism-familiyangiz" : "Full name"}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white placeholder-slate-500"
            />
          </div>
          <div>
            <label className="mb-1 block text-slate-300">{t.university}</label>
            <input
              required
              value={university}
              onChange={(e) => setUniversity(e.target.value)}
              placeholder={lang === "uz" ? "Universitet nomi" : "University name"}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white placeholder-slate-500"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-slate-300">{t.email}</label>
              <input
                type="email"
                value={universityEmail}
                onChange={(e) => setUniversityEmail(e.target.value)}
                placeholder="name@university.edu"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white placeholder-slate-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-slate-300">{t.studentId}</label>
              <input
                required
                value={studentIdCode}
                onChange={(e) => setStudentIdCode(e.target.value)}
                placeholder="ID-2026-0001"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white placeholder-slate-500"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-slate-300">{t.dormRoom}</label>
            <input
              required
              value={dormRoom}
              onChange={(e) => setDormRoom(e.target.value)}
              placeholder={lang === "uz" ? "Yotoqxona va xona raqami" : "Dorm & room number"}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white placeholder-slate-500"
            />
          </div>
          <button
            type="submit"
            className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
          >
            <CheckCircle2 className="h-4 w-4" />
            <span>{lang === "uz" ? "Tekshiruvga yuborish" : "Submit for Review"}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
