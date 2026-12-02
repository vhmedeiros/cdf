import { NextApiRequest, NextApiResponse } from "next";
import { createRouter } from "next-connect";
import { z } from "zod";
import controller from "@/infra/controller";
import emailService from "@/infra/email";
import { ServiceError, ValidationError } from "@/infra/errors";
import { checkRateLimit, getClientIp } from "@/infra/rate-limit";
import PasswordReset from "@/models/passwordReset";
import User from "@/models/user";

const router = createRouter<NextApiRequest, NextApiResponse>();

router.use(controller.injectAnonymousOrUser);

router.post(postHandler);

const RequestPasswordResetSchema = z.object({
  email: z.string().trim().email("E-mail inválido."),
});

async function postHandler(req: NextApiRequest, res: NextApiResponse) {
  const parsed = RequestPasswordResetSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new ValidationError({ message: parsed.error.issues[0].message });
  }

  const normalizedEmail = parsed.data.email.toLowerCase();
  const ip = getClientIp(req);

  // Rate-limit por IP e por e-mail para impedir spam de envios e abuso de banco
  await checkRateLimit({
    key: `password-reset:ip:${ip}`,
    maxAttempts: 10,
    windowSeconds: 15 * 60,
  });
  await checkRateLimit({
    key: `password-reset:email:${normalizedEmail}`,
    maxAttempts: 3,
    windowSeconds: 15 * 60,
  });

  if (!emailService.isConfigured()) {
    throw new ServiceError({
      message: "O envio automático de e-mails não está configurado no momento.",
      action: "Peça ao administrador da plataforma para gerar um link de redefinição de senha.",
    });
  }

  const user = await User.findByEmail(normalizedEmail);

  let resetToken: string | undefined;

  // Por segurança, se o e-mail não existir, não revelamos isso ao cliente.
  // Retornamos a mesma resposta de sucesso para evitar "user enumeration".
  if (user) {
    const passwordReset = await PasswordReset.create(user.id);
    resetToken = passwordReset.token;

    const webserverOrigin = (process.env.WEBSERVER_ORIGIN || "http://localhost:3000").replace(
      /\/+$/,
      "",
    );
    const resetUrl = `${webserverOrigin}/redefinir-senha?token=${resetToken}`;
    const safeName = emailService.escapeHtml(user.display_name || "Estudante");

    try {
      await emailService.send({
        to: user.email,
        subject: "Redefinição de senha — Plataforma Aula",
        text: [
          `Olá ${user.display_name || "Estudante"},`,
          "",
          "Recebemos uma solicitação para redefinir a sua senha na Plataforma Aula.",
          "Acesse o link abaixo para criar uma nova senha (válido por 2 horas e de uso único):",
          resetUrl,
          "",
          "Se você não solicitou esta alteração, ignore esta mensagem.",
        ].join("\n"),
        html: `
          <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1f1f23; max-width: 520px;">
            <p>Olá <strong>${safeName}</strong>,</p>
            <p>Recebemos uma solicitação para redefinir a sua senha na <strong>Plataforma Aula</strong>.</p>
            <p style="margin: 24px 0;">
              <a
                href="${resetUrl}"
                style="display: inline-block; background: #d4af37; color: #0b0b0c; font-weight: bold; text-decoration: none; padding: 12px 20px; border-radius: 10px;"
              >
                Redefinir minha senha
              </a>
            </p>
            <p style="font-size: 13px; color: #555;">
              Este link é válido por <strong>2 horas</strong> e pode ser utilizado apenas uma vez.
            </p>
            <p style="font-size: 12px; color: #777; word-break: break-all;">
              Se o botão não funcionar, copie e cole este endereço no navegador:<br />
              ${resetUrl}
            </p>
            <p style="font-size: 12px; color: #777;">
              Se você não solicitou esta alteração, ignore este e-mail.
            </p>
          </div>
        `,
      });
    } catch (error) {
      // Não expomos falha de entrega apenas quando o usuário existe, evitando user enumeration
      console.error("Failed to send password reset email:", error);
    }
  }

  return res.status(200).json({
    message: "Se o e-mail informado estiver cadastrado, você receberá as instruções em instantes.",
    // Em dev/test, retornamos o token para facilitar a validação nos testes de integração
    token: process.env.NODE_ENV !== "production" ? resetToken : undefined,
  });
}

export default router.handler(controller.errorHandlers);
