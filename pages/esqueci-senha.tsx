import React, { useState } from "react";
import Head from "next/head";
import Link from "next/link";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Loader2,
  Mail,
  ShieldCheck,
} from "lucide-react";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; action?: string } | null>(null);
  const [sentMessage, setSentMessage] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const res = await fetch("/api/v1/password-resets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        setError({
          message: data.message || "Não foi possível enviar o link de recuperação.",
          action: data.action,
        });
        return;
      }

      setSentMessage(
        data.message ||
          "Se o e-mail informado estiver cadastrado, você receberá as instruções em instantes.",
      );
    } catch {
      setError({
        message: "Erro ao conectar com o servidor.",
        action: "Verifique sua conexão e tente novamente.",
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <Head>
        <title>Recuperar Senha — Aula</title>
      </Head>

      <div className="min-h-screen min-h-[100dvh] bg-[#0b0b0c] flex items-center justify-center p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] relative overflow-hidden">
        {/* Glow de fundo dourado */}
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-96 h-96 bg-[#d4af37]/5 rounded-full blur-3xl pointer-events-none" />

        <div className="w-full max-w-md bg-[#131315] border border-[#2a2a2e] rounded-2xl p-6 sm:p-8 shadow-2xl space-y-6 relative z-10">
          {/* Logo & Título */}
          <div className="text-center space-y-2">
            <span className="inline-flex w-10 h-10 rounded-xl bg-gradient-to-br from-[#d4af37] to-[#f5d76e] items-center justify-center font-bold text-black font-serif text-xl shadow-md mb-2">
              A
            </span>
            <h1 className="text-xl sm:text-2xl font-serif font-bold text-[#ece9e2]">
              Recuperar Senha
            </h1>
            <p className="text-xs text-[#9a978f]">
              Informe seu e-mail cadastrado para receber um link de redefinição
            </p>
          </div>

          {sentMessage ? (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-[#6fbf73]/10 border border-[#6fbf73]/30 text-xs text-[#ece9e2] space-y-2">
                <div className="flex items-center gap-2 text-[#6fbf73] font-semibold">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>Solicitação registrada</span>
                </div>
                <p className="text-[#ece9e2]/90 leading-relaxed">{sentMessage}</p>
                <p className="text-[11px] text-[#9a978f] leading-relaxed">
                  Confira também a caixa de spam. O link tem validade de{" "}
                  <strong className="text-[#ece9e2]">2 horas</strong> e funciona apenas uma vez. Se
                  não receber, peça ao administrador para gerar o link diretamente pelo painel.
                </p>
              </div>

              <div className="flex flex-col gap-2">
                <Link
                  href="/login"
                  className="w-full py-3 px-4 min-h-[44px] bg-gradient-to-r from-[#d4af37] to-[#f5d76e] text-black font-semibold text-sm sm:text-xs rounded-xl hover:opacity-95 transition flex items-center justify-center gap-2 shadow-md"
                >
                  <ArrowLeft className="w-4 h-4" />
                  <span>Voltar para o login</span>
                </Link>

                <button
                  type="button"
                  onClick={() => {
                    setSentMessage(null);
                    setError(null);
                  }}
                  className="w-full min-h-[44px] py-2.5 px-4 rounded-xl border border-[#2a2a2e] bg-[#1b1b1e] text-xs font-medium text-[#9a978f] hover:text-[#ece9e2] hover:border-[#d4af37]/50 transition"
                >
                  Tentar outro e-mail
                </button>
              </div>
            </div>
          ) : (
            <>
              {error && (
                <div className="p-3 rounded-lg bg-[#e5484d]/10 border border-[#e5484d]/30 text-xs text-[#e5484d] space-y-1">
                  <div className="flex items-center justify-center gap-2 text-center font-medium">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{error.message}</span>
                  </div>
                  {error.action && (
                    <p className="text-[11px] text-[#ece9e2]/80 text-center">{error.action}</p>
                  )}
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-4">
                <div className="space-y-1">
                  <label htmlFor="forgot-email" className="text-xs text-[#9a978f] font-medium">
                    E-mail
                  </label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#9a978f] pointer-events-none" />
                    <input
                      id="forgot-email"
                      type="email"
                      required
                      autoComplete="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="seu@email.com"
                      className="w-full pl-9 pr-3 py-2.5 sm:py-2 text-base sm:text-xs bg-[#1b1b1e] border border-[#2a2a2e] rounded-lg text-[#ece9e2] placeholder-[#9a978f] focus:outline-none focus:border-[#d4af37]"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full py-3 px-4 min-h-[44px] bg-gradient-to-r from-[#d4af37] to-[#f5d76e] text-black font-semibold text-sm sm:text-xs rounded-xl hover:opacity-95 transition flex items-center justify-center gap-2 shadow-md disabled:opacity-50"
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Enviando...</span>
                    </>
                  ) : (
                    <>
                      <span>Enviar link de recuperação</span>
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </form>

              <div className="text-center">
                <Link
                  href="/login"
                  className="inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3 text-xs text-[#9a978f] hover:text-[#d4af37] transition"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Voltar para o login</span>
                </Link>
              </div>
            </>
          )}

          {/* Rodapé discreto de segurança */}
          <div className="pt-4 border-t border-[#1b1b1e] text-center">
            <div className="inline-flex items-center gap-1.5 text-[11px] text-[#9a978f]">
              <ShieldCheck className="w-3.5 h-3.5 text-[#d4af37]" />
              <span>Ambiente de Estudos Seguro</span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
