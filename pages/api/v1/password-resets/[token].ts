import { NextApiRequest, NextApiResponse } from "next";
import { createRouter } from "next-connect";
import { z } from "zod";
import controller from "@/infra/controller";
import { CustomError, NotFoundError, ValidationError } from "@/infra/errors";
import { getClientIp, resetRateLimit } from "@/infra/rate-limit";
import PasswordReset from "@/models/passwordReset";
import User from "@/models/user";

const router = createRouter<NextApiRequest, NextApiResponse>();

router.use(controller.injectAnonymousOrUser);

class GoneError extends CustomError {
  constructor() {
    super({
      name: "GoneError",
      message: "Este link de redefinição já foi utilizado.",
      action: "Solicite um novo link de redefinição de senha.",
      statusCode: 410,
    });
  }
}

router.get(getHandler);
router.patch(patchHandler);

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  const visible = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

async function validateAndLoadReset(rawToken: unknown) {
  if (!rawToken || typeof rawToken !== "string" || !rawToken.trim()) {
    throw new ValidationError({
      message: "Token de redefinição inválido.",
      action: "Verifique o link recebido ou solicite uma nova redefinição.",
    });
  }

  const token = rawToken.trim();
  const passwordReset = await PasswordReset.findByToken(token);

  if (!passwordReset) {
    throw new NotFoundError({
      message: "Link de redefinição não encontrado ou inválido.",
      action: "Verifique o link ou solicite uma nova redefinição.",
    });
  }

  if (passwordReset.used_at) {
    throw new GoneError();
  }

  if (passwordReset.expires_at < new Date()) {
    throw new ValidationError({
      message: "Este link de redefinição expirou.",
      action: "Solicite um novo link de redefinição de senha.",
    });
  }

  return { token, passwordReset };
}

async function getHandler(req: NextApiRequest, res: NextApiResponse) {
  const { passwordReset } = await validateAndLoadReset(req.query.token);
  const user = await User.findById(passwordReset.user_id);

  if (!user) {
    throw new NotFoundError({
      message: "Usuário associado ao link não encontrado.",
      action: "Solicite um novo link ou entre em contato com o administrador.",
    });
  }

  return res.status(200).json({
    valid: true,
    masked_email: maskEmail(user.email),
    expires_at: passwordReset.expires_at,
  });
}

const ResetPasswordSchema = z.object({
  password: z
    .string()
    .min(8, "A nova senha deve ter no mínimo 8 caracteres.")
    .max(72, "A nova senha deve ter no máximo 72 caracteres."),
});

async function patchHandler(req: NextApiRequest, res: NextApiResponse) {
  const { token } = await validateAndLoadReset(req.query.token);

  const parsed = ResetPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new ValidationError({ message: parsed.error.issues[0].message });
  }

  const { password } = parsed.data;
  const resetResult = await PasswordReset.consumeAndResetPassword(token, password);

  if (!resetResult) {
    throw new GoneError();
  }

  // Caso o usuário tenha se bloqueado por tentativas erradas antes do reset, libera o IP atual
  const ip = getClientIp(req);
  await resetRateLimit(`login:${ip}:${resetResult.email.toLowerCase()}`).catch(() => {});

  return res.status(200).json({
    message: "Senha alterada com sucesso! Você já pode fazer login.",
  });
}

export default router.handler(controller.errorHandlers);
