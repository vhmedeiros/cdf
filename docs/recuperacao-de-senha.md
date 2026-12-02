# Sistema de Recuperação de Senha (2 Modos)

> Documentação técnica e funcional da implementação de redefinição de senha da plataforma **Aula**, realizada na branch `feat/password-reset`.

---

## 1. Para que serve esta implementação?

Antes desta entrega, a plataforma já possuía parte do backend na tabela `password_resets`, mas **não havia interface de usuário** para solicitar nem concluir a troca de senha quando um aluno esquecia suas credenciais, além de não existir uma alternativa caso o servidor SMTP ainda não estivesse configurado em produção.

Esta implementação resolve o problema oferecendo **dois modos complementares** que convergem para a mesma página segura de redefinição (`/redefinir-senha?token=...`):

1. **Modo 1 — Self-Service por E-mail (`/esqueci-senha`):**
   - O próprio aluno clica em **"Esqueci minha senha"** na tela de login (`/login`), informa o e-mail e recebe automaticamente um link de uso único (validade de **2 horas**) via SMTP (ou **Mailcatcher** em desenvolvimento).
2. **Modo 2 — Link Assistido pelo Administrador (`/admin/invites`):**
   - Na lista de _"Alunos Cadastrados na Plataforma"_, o administrador possui um botão **"Resetar senha"** ao lado de cada usuário.
   - Ao clicar, o sistema gera um token na mesma tabela `password_resets` e exibe o link pronto para copiar e enviar por WhatsApp, Telegram ou e-mail — permitindo atender alunos **mesmo sem SMTP configurado em produção**.

---

## 2. Visão geral dos fluxos

```text
Modo 1 (Self-Service)                      Modo 2 (Admin)
  /login ("Esqueci minha senha")             /admin/invites ("Resetar senha")
        │                                          │
        ▼                                          ▼
  POST /api/v1/password-resets               POST /api/v1/admin/users/[id]/password-reset
  (envia e-mail com token)                   (retorna link copiável para o Admin)
        │                                          │
        └────────────────────┬─────────────────────┘
                             ▼
               /redefinir-senha?token=...
                 1. GET  /api/v1/password-resets/[token]   (valida antes de exibir o form)
                 2. PATCH /api/v1/password-resets/[token]  (troca senha + revoga sessões)
                             │
                             ▼
                  /login?reset=success
```

---

## 3. O que foi implementado

### 3.1 Models e Banco de Dados (`models/`)

- **`models/user.ts`:**
  - Normalização `trim().toLowerCase()` na criação de usuário e busca case-insensitive em `findByEmail` (`WHERE LOWER(email) = LOWER($1)`).
  - Extração do helper compartilhado `hashPassword` (`bcryptjs`, cost `10`).
- **`models/session.ts`:**
  - Novo método `deleteAllByUserId(userId)` para invalidar todas as sessões ativas do usuário quando a senha é redefinida.
- **`models/passwordReset.ts`:**
  - `create(userId)`: dentro de transação, invalida tokens pendentes anteriores do mesmo usuário (`used_at IS NULL`) antes de inserir o novo token (validade de 2 horas, 48 bytes aleatórios em hex).
  - `consumeAndResetPassword(token, newPassword)`: executa em transação atômica o consumo do token (`WHERE token = $1 AND used_at IS NULL AND expires_at > now()`), atualização do hash da senha em `users` e revogação de todas as sessões em `sessions`.

### 3.2 Infraestrutura e Rate Limiting (`infra/`)

- **`infra/email.ts`:**
  - `isConfigured()`: verifica se `EMAIL_SMTP_HOST` está configurado em produção (mantendo Mailcatcher como padrão em desenvolvimento/testes).
  - Timeouts explícitos no transporter do `nodemailer` (`connectionTimeout: 10000`, `greetingTimeout: 10000`, `socketTimeout: 15000`) para evitar requisições travadas.
  - `escapeHtml()`: sanitiza o nome do usuário antes de interpolar no HTML do e-mail.
- **`infra/rate-limit.ts`:**
  - Helper `getClientIp(req)` padronizado para extrair o IP real considerando cabeçalhos `x-forwarded-for` atrás do Nginx/Caddy.
- **`infra/nginx/prod.conf`:**
  - Zona dedicada `password_reset_limit` (`5r/m`, `burst=5`) aplicada em `location = /api/v1/password-resets` para barrar flood antes de chegar ao Node.js.

### 3.3 Rotas da API (`pages/api/v1/`)

- **`POST /api/v1/password-resets` (`pages/api/v1/password-resets/index.ts`):**
  - Normaliza o e-mail, aplica rate-limit no Redis por IP (`10` tentativas / 15 min) e por e-mail (`3` tentativas / 15 min).
  - Retorna `503 ServiceError` amigável antes de consultar o usuário caso o SMTP não esteja configurado em produção (sem vazar existência de conta).
  - Mantém proteção contra _user enumeration_ (sempre responde `200` com a mesma mensagem para e-mails válidos sintaticamente, mesmo quando o envio falha internamente).
- **`GET` e `PATCH /api/v1/password-resets/[token]` (`pages/api/v1/password-resets/[token].ts`):**
  - `GET`: valida existência (`404`), uso prévio (`410 GoneError`) e expiração (`400 ValidationError`), retornando `{ valid: true, masked_email, expires_at }`.
  - `PATCH`: consome o token atomicamente, atualiza a senha, revoga todas as sessões antigas do usuário e limpa eventual bloqueio (`429`) de login no Redis para o IP atual.
- **`POST /api/v1/admin/users/[id]/password-reset` (`pages/api/v1/admin/users/[id]/password-reset.ts`):**
  - Protegido por `canRequest("create:invite")`, valida UUID (`400`), verifica existência do usuário (`404`) e retorna `{ token, expires_at, user }` (`201`).
- **`POST /api/v1/sessions` (`pages/api/v1/sessions/index.ts`):**
  - Passa a usar `getClientIp(req)` e normalizar o e-mail na chave de rate-limit e autenticação, garantindo compatibilidade total com o desbloqueio pós-reset.

### 3.4 Frontend Responsivo e Painel Admin (`pages/` e `components/`)

Todas as telas seguem a identidade visual **"Biblioteca Noturna"** (`#0b0b0c`, `#131315`, `#1b1b1e`, `#2a2a2e`, `#ece9e2`, `#9a978f`, `#d4af37`, `#f5d76e`), com suporte a áreas seguras (`safe-area-inset`), alvos de toque mínimos de `44px` no mobile e inputs `>= 16px` abaixo de `md` para evitar zoom automático no iOS Safari:

- **`pages/login.tsx`:** link _"Esqueci minha senha"_ e banner de sucesso quando redirecionado com `?reset=success`.
- **`pages/esqueci-senha.tsx`:** tela de solicitação com tratamento claro para erros `429`/`503` e instruções pós-envio.
- **`pages/redefinir-senha.tsx`:** validação antecipada do token ao abrir a página, exibição do e-mail mascarado (ex.: `al***@dominio.com`), checklist em tempo real (mínimo 8 caracteres + senhas iguais), botão de mostrar/ocultar senhas, limpeza do cache SWR de `/api/v1/user` e redirecionamento para `/login?reset=success`.
- **`components/layout/MobileBottomNav.tsx`:** barra inferior ocultada também em `/esqueci-senha`, `/redefinir-senha` e `/invites/[token]`.
- **`pages/admin/invites/index.tsx`:** botão **"Resetar senha"** por usuário e card com link pronto + cópia segura (com fallback de clipboard).

### 3.5 Testes Automatizados (`tests/`)

- **`tests/integration/api/v1/password-resets/post.test.ts`:** testes de integração cobrindo `POST`, `GET`, `PATCH`, normalização de e-mail, invalidação de tokens antigos, revogação de sessões ativas, desbloqueio de rate-limit de login, rate-limit de solicitações e endpoint administrativo.
- **`tests/e2e/password-reset.spec.ts`:** testes E2E com Playwright cobrindo fluxo completo mobile (`390x844`, sem overflow horizontal) e fluxo desktop via painel admin (`/admin/invites`).

---

## 4. Cenários reais prevenidos

| Cenário real                                                  | Como foi tratado                                                                                                             |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Auto-capitalização de e-mail no celular (`Joao@email.com`)    | Normalização `trim().toLowerCase()` na API e busca `LOWER(email)` no PostgreSQL.                                             |
| Aluno bloqueado por 5 senhas erradas (`429`) antes de resetar | `PATCH` limpa a chave `login:<ip>:<email>` no Redis ao concluir a redefinição.                                               |
| Conta comprometida com sessão aberta em outro aparelho        | `consumeAndResetPassword` deleta todas as linhas de `sessions` do usuário em transação.                                      |
| Duplo clique ou uso simultâneo do mesmo link                  | `UPDATE ... WHERE used_at IS NULL AND expires_at > now()` atômico; segunda tentativa recebe `410`.                           |
| Usuário solicita o link várias vezes seguidas                 | Cada novo token invalida os tokens pendentes anteriores daquele usuário; rate-limit no Redis e Nginx impede spam.            |
| Link expirado ou copiado errado no WhatsApp                   | `GET` valida o token logo ao abrir `/redefinir-senha`, antes do usuário digitar a nova senha.                                |
| Produção sem SMTP configurado                                 | `email.isConfigured()` falha com `503` claro (antes da consulta ao banco) e o Admin pode gerar o link manualmente no painel. |
| `WEBSERVER_ORIGIN` configurado com `/` no final               | URL normalizada com `.replace(/\/+$/, "")`.                                                                                  |

---

## 5. Como usar em desenvolvimento e produção

### Em desenvolvimento

1. Suba os serviços com `npm run dev` (o **Mailcatcher** fica acessível em `http://localhost:1080` para visualizar os e-mails disparados).
2. Ou acesse `/admin/invites` como administrador e clique em **"Resetar senha"** em qualquer usuário para copiar o link diretamente.

### Em produção (VPS)

Para habilitar o **Modo 1 (e-mail automático)**, configure no `.env.production` da VPS as variáveis de SMTP de um provedor (ex.: Resend, Brevo ou Gmail SMTP):

```env
WEBSERVER_ORIGIN=https://seu-dominio.com
EMAIL_SMTP_HOST=smtp.seu-provedor.com
EMAIL_SMTP_PORT=587
EMAIL_SMTP_SECURE=false
EMAIL_SMTP_USER=usuario_smtp
EMAIL_SMTP_PASSWORD=senha_smtp
EMAIL_FROM="Plataforma Aula <no-reply@seu-dominio.com>"
```

Enquanto essas variáveis não estiverem preenchidas, o **Modo 2 (via painel `/admin/invites`)** já funciona normalmente sem depender de SMTP.
