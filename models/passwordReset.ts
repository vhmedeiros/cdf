import crypto from "node:crypto";
import database from "@/infra/database";
import User from "@/models/user";

export type PasswordReset = {
  id: string;
  token: string;
  user_id: string;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

// Duração do token de redefinição: 2 horas
const RESET_EXPIRY_MS = 2 * 60 * 60 * 1000;

function generateToken(): string {
  return crypto.randomBytes(48).toString("hex");
}

/**
 * Generates a new single-use reset token for the user and invalidates any
 * previously unused tokens so old links cannot remain active.
 */
async function create(userId: string): Promise<PasswordReset> {
  const token = generateToken();
  const expiresAt = new Date(Date.now() + RESET_EXPIRY_MS);

  const client = await database.getNewClient();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE password_resets
       SET used_at = now(), updated_at = now()
       WHERE user_id = $1 AND used_at IS NULL`,
      [userId],
    );

    const result = await client.query<PasswordReset>(
      `INSERT INTO password_resets (token, user_id, expires_at)
       VALUES ($1, $2, $3)
       RETURNING id, token, user_id, expires_at, used_at, created_at, updated_at`,
      [token, userId, expiresAt],
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function findByToken(token: string): Promise<PasswordReset | null> {
  const result = await database.query<PasswordReset>(
    `SELECT id, token, user_id, expires_at, used_at, created_at, updated_at
     FROM password_resets
     WHERE token = $1
     LIMIT 1`,
    [token],
  );

  return result.rows[0] ?? null;
}

async function markAsUsed(token: string): Promise<void> {
  await database.query(
    `UPDATE password_resets SET used_at = now(), updated_at = now() WHERE token = $1`,
    [token],
  );
}

/**
 * Atomically consumes a valid reset token, updates the user's password, and
 * revokes all active sessions for that user in a single transaction.
 */
async function consumeAndResetPassword(
  token: string,
  newPassword: string,
): Promise<{ userId: string; email: string } | null> {
  const hashedPassword = await User.hashPassword(newPassword);
  const client = await database.getNewClient();

  try {
    await client.query("BEGIN");

    const consumed = await client.query<PasswordReset>(
      `UPDATE password_resets
       SET used_at = now(), updated_at = now()
       WHERE token = $1
         AND used_at IS NULL
         AND expires_at > now()
       RETURNING id, token, user_id, expires_at, used_at, created_at, updated_at`,
      [token],
    );

    const resetRow = consumed.rows[0];
    if (!resetRow) {
      await client.query("ROLLBACK");
      return null;
    }

    const updatedUser = await client.query<{ id: string; email: string }>(
      `UPDATE users
       SET password = $1, updated_at = now()
       WHERE id = $2
       RETURNING id, email`,
      [hashedPassword, resetRow.user_id],
    );

    if (!updatedUser.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }

    // Revoga todas as sessões ativas para proteger a conta após redefinição
    await client.query(`DELETE FROM sessions WHERE user_id = $1`, [resetRow.user_id]);

    await client.query("COMMIT");
    return {
      userId: updatedUser.rows[0].id,
      email: updatedUser.rows[0].email,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

const PasswordReset = {
  create,
  findByToken,
  markAsUsed,
  consumeAndResetPassword,
};

export default PasswordReset;
