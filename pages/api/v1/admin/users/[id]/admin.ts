import { NextApiRequest, NextApiResponse } from "next";
import { createRouter } from "next-connect";
import { z } from "zod";
import controller from "@/infra/controller";
import { ForbiddenError, NotFoundError, ValidationError } from "@/infra/errors";
import User from "@/models/user";

const router = createRouter<NextApiRequest, NextApiResponse>();

router.use(controller.injectAnonymousOrUser);
router.patch(controller.canRequest("create:invite"), patchHandler);

const UserIdSchema = z.string().uuid("ID do usuário inválido.");
const UpdateAdminSchema = z.object({
  is_admin: z.boolean({
    required_error: "Informe se o usuário deve ser administrador.",
    invalid_type_error: "Informe se o usuário deve ser administrador.",
  }),
});

async function patchHandler(req: NextApiRequest, res: NextApiResponse) {
  const parsedId = UserIdSchema.safeParse(req.query.id);
  if (!parsedId.success) {
    throw new ValidationError({ message: parsedId.error.issues[0].message });
  }

  const parsedBody = UpdateAdminSchema.safeParse(req.body);
  if (!parsedBody.success) {
    throw new ValidationError({ message: parsedBody.error.issues[0].message });
  }

  const currentUser = req.context.user as { id?: string } | undefined;
  const { is_admin } = parsedBody.data;

  if (currentUser?.id === parsedId.data && !is_admin) {
    throw new ForbiddenError({
      message: "Você não pode remover seu próprio acesso de administrador.",
    });
  }

  const targetUser = await User.findById(parsedId.data);
  if (!targetUser) {
    throw new NotFoundError({ message: "Usuário não encontrado." });
  }

  const updatedUser = await User.setAdmin(parsedId.data, is_admin);

  return res.status(200).json({
    id: updatedUser?.id ?? targetUser.id,
    features: updatedUser?.features ?? targetUser.features,
    is_admin,
  });
}

export default router.handler(controller.errorHandlers);
