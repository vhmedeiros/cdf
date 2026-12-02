import { NextApiRequest, NextApiResponse } from "next";
import { createRouter } from "next-connect";
import { z } from "zod";
import controller from "@/infra/controller";
import { NotFoundError, ValidationError } from "@/infra/errors";
import PasswordReset from "@/models/passwordReset";
import User from "@/models/user";

const router = createRouter<NextApiRequest, NextApiResponse>();

router.use(controller.injectAnonymousOrUser);
router.post(controller.canRequest("create:invite"), postHandler);

const UserIdSchema = z.string().uuid("ID do usuário inválido.");

async function postHandler(req: NextApiRequest, res: NextApiResponse) {
  const parsedId = UserIdSchema.safeParse(req.query.id);
  if (!parsedId.success) {
    throw new ValidationError({ message: parsedId.error.issues[0].message });
  }

  const targetUser = await User.findById(parsedId.data);
  if (!targetUser) {
    throw new NotFoundError({ message: "Usuário não encontrado." });
  }

  const passwordReset = await PasswordReset.create(targetUser.id);

  return res.status(201).json({
    token: passwordReset.token,
    expires_at: passwordReset.expires_at,
    user: {
      id: targetUser.id,
      email: targetUser.email,
      display_name: targetUser.display_name,
    },
  });
}

export default router.handler(controller.errorHandlers);
