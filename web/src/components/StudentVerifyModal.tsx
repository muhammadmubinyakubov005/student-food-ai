"use client";

import { FormEvent, useEffect, useState } from "react";
import { CheckCircle2, GraduationCap, X } from "lucide-react";
import { I18N, Lang } from "@/lib/i18n";

export interface VerifiedStudentInfo {
  fullName: string;
  university: string;
  universityEmail: string;
  studentIdCode: string;
  dormRoom: string;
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
  const [fullName, setFullName] = useState(current?.fullName ?? "Azizbek Tursunov");
  const [university, setUniversity] = useState(
    current?.university ?? "Tashkent State University of Economics"
  );
  const [universityEmail, setUniversityEmail] = useState(
    current?.universityEmail ?? "aziz@student.edu"
  );
  const [studentIdCode, setStudentIdCode] = useState(current?.studentIdCode ?? "TSUE-2027-0412");
  const [dormRoom, setDormRoom] = useState(current?.dormRoom ?? "Dorm #3, Room 308");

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
    onVerify({
      fullName: fullName.trim() || "Verified Student",
      university: university.trim(),
      universityEmail: universityEmail.trim(),
      studentIdCode: studentIdCode.trim(),
      dormRoom: dormRoom.trim(),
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

        <p className="mb-4 text-xs text-slate-400">{t.desc}</p>

        <form onSubmit={handleSubmit} className="space-y-3 text-xs">
          <div>
            <label className="mb-1 block text-slate-300">{t.fullName}</label>
            <input
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
            />
          </div>
          <div>
            <label className="mb-1 block text-slate-300">{t.university}</label>
            <input
              required
              value={university}
              onChange={(e) => setUniversity(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-slate-300">{t.email}</label>
              <input
                required
                type="email"
                value={universityEmail}
                onChange={(e) => setUniversityEmail(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-slate-300">{t.studentId}</label>
              <input
                required
                value={studentIdCode}
                onChange={(e) => setStudentIdCode(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-slate-300">{t.dormRoom}</label>
            <input
              required
              value={dormRoom}
              onChange={(e) => setDormRoom(e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
            />
          </div>
          <button
            type="submit"
            className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
          >
            <CheckCircle2 className="h-4 w-4" /> {t.submit}
          </button>
        </form>
      </div>
    </div>
  );
}