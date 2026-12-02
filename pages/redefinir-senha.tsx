import React, { useEffect, useState } from "react";
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { useSWRConfig } from "swr";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  ShieldCheck,
} from "lucide-react";

type TokenValidationState = {
  masked_email: string;
  expires_at: string;
};

export default function ResetPasswordPage() {
  const router = useRouter();
  const { mutate } = useSWRConfig();

  const rawToken = router.query.token;
  const token =
    typeof rawToken === "string"
      ? rawToken.trim()
      : Array.isArray(rawToken)
        ? (rawToken[0]?.trim() ?? "")
        : "";

  const [validating, setValidating] = useState(true);
  const [tokenInfo, setTokenInfo] = useState<TokenValidationState | null>(null);
  const [tokenError, setTokenError] = useState<{ message: string; action?: string } | null>(null);

  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPasswords, setShowPasswords] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [resetDone, setResetDone] = useState(false);

  useEffect(() => {
    if (!router.isReady) return;

    if (!token) {
      setValidating(false);
      setTokenError({
        message: "Link de redefinição ausente ou incompleto.",
        action: "Solicite um novo link de redefinição de senha ou peça ao administrador.",
      });
      return;
    }

    let cancelled = false;
    setValidating(true);
    setTokenError(null);

    fetch(`/api/v1/password-resets/${encodeURIComponent(token)}`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;

        if (!res.ok) {
          setTokenError({
            message: data.message || "Este link de redefinição é inválido ou expirou.",
            action: data.action || "Solicite um novo link de redefinição de senha.",
          });
          setTokenInfo(null);
          return;
        }

        setTokenInfo({
          masked_email: data.masked_email,
          expires_at: data.expires_at,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setTokenError({
          message: "Não foi possível validar o link no momento.",
          action: "Verifique sua conexão e recarregue a página.",
        });
      })
      .finally(() => {
        if (!cancelled) setValidating(false);
      });

    return () => {
      cancelled = true;
    };
  }, [router.isReady, token]);

  useEffect(() => {
    if (!resetDone) return;
    const timeout = setTimeout(() => {
      router.push("/login?reset=success");
    }, 2200);
    return () => clearTimeout(timeout);
  }, [resetDone, router]);

  const hasMinLength = password.length >= 8;
  const passwordsMatch = confirmPassword.length > 0 && password === confirmPassword;
  const canSubmit = hasMinLength && passwordsMatch && !submitting;
  const inputType = showPasswords ? "text" : "password";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);

    if (!hasMinLength) {
      setFormError("A nova senha deve ter no mínimo 8 caracteres.");
      return;
    }

    if (password.length > 72) {
      setFormError("A nova senha deve ter no máximo 72 caracteres.");
      return;
    }

    if (!passwordsMatch) {
      setFormError("As senhas não coincidem.");
      return;
    }

    setSubmitting(true);

    try {
      const res = await fetch(`/api/v1/password-resets/${encodeURIComponent(token)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        if (res.status === 404 || res.status === 410) {
          setTokenError({
            message: data.message || "Este link de redefinição não é mais válido.",
            action: data.action || "Solicite um novo link de redefinição de senha.",
          });
          setTokenInfo(null);
          return;
        }
        throw new Error(data.message || "Não foi possível redefinir a senha.");
      }

      // Garante que qualquer sessão em cache seja limpa localmente
      await mutate("/api/v1/user", undefined, false);
      setResetDone(true);
    } catch (err: any) {
      setFormError(err.message || "Ocorreu um erro ao redefinir sua senha.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <Head>
        <title>Redefinir Senha — Aula</title>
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
              Redefinir Senha
            </h1>
            <p className="text-xs text-[#9a978f]">
              Crie uma nova senha de acesso para a Plataforma Aula
            </p>
          </div>

          {validating ? (
            <div className="py-10 flex flex-col items-center justify-center gap-3 text-xs text-[#9a978f]">
              <Loader2 className="w-5 h-5 animate-spin text-[#d4af37]" />
              <span>Validando link de redefinição...</span>
            </div>
          ) : resetDone ? (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-[#6fbf73]/10 border border-[#6fbf73]/30 text-xs text-[#ece9e2] space-y-2 text-center">
                <CheckCircle2 className="w-6 h-6 mx-auto text-[#6fbf73]" />
                <p className="font-semibold text-[#6fbf73]">Senha alterada com sucesso!</p>
                <p className="text-[11px] text-[#ece9e2]/80">
                  Por segurança, todas as sessões anteriores foram desconectadas. Redirecionando
                  para o login...
                </p>
              </div>

              <Link
                href="/login?reset=success"
                className="w-full py-3 px-4 min-h-[44px] bg-gradient-to-r from-[#d4af37] to-[#f5d76e] text-black font-semibold text-sm sm:text-xs rounded-xl hover:opacity-95 transition flex items-center justify-center gap-2 shadow-md"
              >
                <span>Ir para o login</span>
                <ArrowRight className="w-4 h-4" />
              </Link>
            </div>
          ) : tokenError ? (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-[#e5484d]/10 border border-[#e5484d]/30 text-xs text-[#e5484d] space-y-2 text-center">
                <AlertCircle className="w-5 h-5 mx-auto" />
                <p className="font-semibold">{tokenError.message}</p>
                {tokenError.action && (
                  <p className="text-[11px] text-[#ece9e2]/80">{tokenError.action}</p>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <Link
                  href="/esqueci-senha"
                  className="w-full py-3 px-4 min-h-[44px] bg-gradient-to-r from-[#d4af37] to-[#f5d76e] text-black font-semibold text-sm sm:text-xs rounded-xl hover:opacity-95 transition flex items-center justify-center gap-2 shadow-md"
                >
                  <span>Solicitar novo link</span>
                  <ArrowRight className="w-4 h-4" />
                </Link>

                <Link
                  href="/login"
                  className="w-full min-h-[44px] py-2.5 px-4 rounded-xl border border-[#2a2a2e] bg-[#1b1b1e] text-xs font-medium text-[#9a978f] hover:text-[#ece9e2] hover:border-[#d4af37]/50 transition flex items-center justify-center gap-1.5"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Voltar para o login</span>
                </Link>
              </div>
            </div>
          ) : tokenInfo ? (
            <form onSubmit={handleSubmit} className="space-y-4">
              {tokenInfo.masked_email && (
                <div className="px-3 py-2 rounded-xl bg-[#1b1b1e]/70 border border-[#2a2a2e] text-xs text-[#9a978f] flex items-center justify-between gap-2">
                  <span>Conta:</span>
                  <span className="font-mono text-[#ece9e2] truncate">
                    {tokenInfo.masked_email}
                  </span>
                </div>
              )}

              {formError && (
                <div className="p-3 rounded-lg bg-[#e5484d]/10 border border-[#e5484d]/30 text-xs text-[#e5484d] flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              <div className="space-y-1">
                <label htmlFor="reset-password" className="text-xs text-[#9a978f] font-medium">
                  Nova Senha
                </label>
                <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#9a978f] pointer-events-none" />
                  <input
                    id="reset-password"
                    type={inputType}
                    required
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Mínimo de 8 caracteres"
                    className="w-full pl-9 pr-3 py-2.5 sm:py-2 text-base sm:text-xs bg-[#1b1b1e] border border-[#2a2a2e] rounded-lg text-[#ece9e2] placeholder-[#9a978f] focus:outline-none focus:border-[#d4af37]"
                  />
                </div>

                {password.length > 0 && (
                  <ul className="space-y-1 pt-1 text-[11px]">
                    <li
                      className={`flex items-center gap-1.5 ${
                        hasMinLength ? "text-[#6fbf73]" : "text-[#9a978f]"
                      }`}
                    >
                      <CheckCircle2 className="w-3 h-3" />
                      Pelo menos 8 caracteres
                    </li>
                    <li
                      className={`flex items-center gap-1.5 ${
                        passwordsMatch ? "text-[#6fbf73]" : "text-[#9a978f]"
                      }`}
                    >
                      <CheckCircle2 className="w-3 h-3" />
                      As duas senhas são iguais
                    </li>
                  </ul>
                )}
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="reset-confirm-password"
                  className="text-xs text-[#9a978f] font-medium"
                >
                  Confirmar Nova Senha
                </label>
                <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#9a978f] pointer-events-none" />
                  <input
                    id="reset-confirm-password"
                    type={inputType}
                    required
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repita a nova senha"
                    className="w-full pl-9 pr-3 py-2.5 sm:py-2 text-base sm:text-xs bg-[#1b1b1e] border border-[#2a2a2e] rounded-lg text-[#ece9e2] placeholder-[#9a978f] focus:outline-none focus:border-[#d4af37]"
                  />
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowPasswords((prev) => !prev)}
                className="inline-flex min-h-[36px] items-center gap-1.5 text-xs text-[#9a978f] transition hover:text-[#ece9e2]"
                aria-pressed={showPasswords}
              >
                {showPasswords ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
                <span>{showPasswords ? "Ocultar senhas" : "Mostrar senhas"}</span>
              </button>

              <button
                type="submit"
                disabled={!canSubmit}
                className="w-full py-3 px-4 min-h-[44px] bg-gradient-to-r from-[#d4af37] to-[#f5d76e] text-black font-semibold text-sm sm:text-xs rounded-xl hover:opacity-95 transition flex items-center justify-center gap-2 shadow-md disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Salvando nova senha...</span>
                  </>
                ) : (
                  <>
                    <span>Salvar Nova Senha</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>

              <div className="text-center">
                <Link
                  href="/login"
                  className="inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3 text-xs text-[#9a978f] hover:text-[#d4af37] transition"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Voltar para o login</span>
                </Link>
              </div>
            </form>
          ) : null}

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
