# Criptografia de Cursos no Google Drive

Este guia explica para que serve a criptografia do Google Drive na plataforma, como gerar sua chave secreta no Windows (CMD/PowerShell) ou Linux/macOS e como preparar os cursos antes do upload.

---

## Para que serve

Na plataforma **Aula**, os vídeos, PDFs e materiais ficam armazenados no Google Drive, mas os alunos assistem sempre através da aplicação (nunca acessam o Drive diretamente).

Esta funcionalidade permite enviar os cursos para o Google Drive de forma **totalmente opaca** — ocultando nomes, extensões e, opcionalmente, todo o conteúdo binário dos arquivos — enquanto a plataforma decodifica tudo automaticamente para os usuários autorizados:

- **Nomes compactos (`c2_...`, 19 caracteres fixos) sem extensão (padrão):** toda pasta e arquivo vira um hash HMAC curto em Base32 minúsculo (`c2_a2b3c4d5e6f7g8h9`), independente do tamanho do título original.
  - **Proteção contra o limite de 260 caracteres do Windows (`MAX_PATH`):** mesmo cursos com árvores profundas (5+ níveis de subpastas) e nomes extensos **encolhem** no Windows ao serem preparados, evitando erros ao copiar, sincronizar ou subir pelo Windows Explorer / Drive Desktop.
  - O mapa de decodificação dos nomes fica salvo dentro do `manifest.cdf` cifrado na raiz do curso.
  - _(Modo alternativo `--stateless`)_: gera nomes `cdf1_...` autossuficientes sem `manifest.cdf` (útil só para árvores rasas, pois o nome cresce proporcionalmente ao título original).
- **Conteúdo cifrado em blocos (`CDF2`, opcional com `--files`):** além dos nomes, cifra os bytes de todos os arquivos em blocos de **256 KiB** (`AES-256-GCM`).
  - O Google Drive não consegue abrir o vídeo, ler o PDF nem identificar o arquivo pelo hash MD5.
  - Como a criptografia é feita em blocos fixos, a plataforma continua suportando **seek instantâneo (`HTTP 206 Range Requests`)** direto do Drive no primeiro acesso e mantém o cache em `.cache/media/` na VPS já decifrado para streaming em máxima velocidade via Nginx (`X-Accel-Redirect`).
  - O `manifest.cdf` cifrado guarda também o tamanho original e a duração dos vídeos/áudios (extraída localmente antes do envio).
- **Retrocompatibilidade:** cursos antigos no Drive sem criptografia continuam funcionando normalmente na mesma instância.

---

## Como gerar a chave

A chave tem **32 bytes (256 bits)** no formato hexadecimal (64 caracteres) ou Base64. Use **uma** das opções abaixo:

### Opção 1 — Pelo próprio script do projeto (Windows CMD, PowerShell ou Linux)

```bash
npx tsx infra/scripts/crypt-course-names.ts --gen-key
```

### Opção 2 — Via Node.js puro

**Windows (CMD ou PowerShell) e Linux/macOS:**

```bash
node -e "console.log('DRIVE_NAME_KEY=' + require('crypto').randomBytes(32).toString('hex'))"
```

### Opção 3 — Via OpenSSL (Linux, macOS ou Git Bash)

```bash
echo "DRIVE_NAME_KEY=$(openssl rand -hex 32)"
```

> **Importante:** guarde essa chave em local seguro (gerenciador de senhas/backup). Sem a chave não é possível decodificar os nomes ou arquivos já enviados ao Drive.

---

## Onde configurar na plataforma

Adicione a chave gerada no arquivo de ambiente correspondente:

- **Desenvolvimento local:** `.env.development`
- **Produção (VPS):** `.env.production`

```env
DRIVE_NAME_KEY=sua_chave_de_64_caracteres_hex_aqui
```

### Variáveis opcionais

- `DRIVE_FILE_KEY=`: use apenas se quiser uma chave **diferente** para criptografar o conteúdo dos arquivos (`CDF2`). Se ficar vazia, a plataforma reaproveita `DRIVE_NAME_KEY` automaticamente (com derivação criptográfica isolada).
- `DRIVE_NAME_OLD_KEYS=` e `DRIVE_FILE_OLD_KEYS=`: lista separada por vírgula de chaves antigas para rotação de chave sem quebrar cursos antigos.

> Sempre reinicie os containers/processos `web` e `worker` após alterar o `.env` para que ambos recebam a chave atualizada.

---

## Como preparar uma pasta de curso antes de enviar ao Drive

Os exemplos abaixo assumem que `DRIVE_NAME_KEY` já está no `.env.development` (ou passe `--key <SUA_CHAVE>` diretamente no comando).

### 1. Simular primeiro sem alterar nada (`--dry-run`)

**Apenas nomes (Fase 1):**

```bash
npx tsx infra/scripts/crypt-course-names.ts "C:\caminho\do\curso" --encrypt --dry-run
```

**Nomes + conteúdo `CDF2` + manifesto de durações (Fase 2, proteção máxima):**

```bash
npx tsx infra/scripts/crypt-course-names.ts "C:\caminho\do\curso" --encrypt --files --dry-run
```

### 2. Aplicar a criptografia na pasta local

**Apenas nomes:**

```bash
npx tsx infra/scripts/crypt-course-names.ts "C:\caminho\do\curso" --encrypt --clean-junk
```

**Nomes + conteúdo `CDF2` + `manifest.cdf`:**

```bash
npx tsx infra/scripts/crypt-course-names.ts "C:\caminho\do\curso" --encrypt --files --clean-junk
```

Depois disso, envie a pasta inteira para o Google Drive e cadastre/sincronize normalmente no painel `/admin/courses/new`.

### 3. Reverter localmente (se precisar conferir ou editar antes de enviar)

```bash
# Se cifrou apenas nomes:
npx tsx infra/scripts/crypt-course-names.ts "C:\caminho\do\curso" --decrypt

# Se cifrou nomes + conteúdo (--files):
npx tsx infra/scripts/crypt-course-names.ts "C:\caminho\do\curso" --decrypt --files
```

---

## Opções do CLI (`infra/scripts/crypt-course-names.ts`)

| Flag                 | O que faz                                                                                          |
| :------------------- | :------------------------------------------------------------------------------------------------- |
| `--encrypt`          | Cifra recursivamente (de baixo para cima) usando nomes compactos `c2_` (19 chars) + `manifest.cdf` |
| `--decrypt`          | Reverte para os nomes (e conteúdos, se `--files`) originais                                        |
| `--files`            | Cifra/decifra também o conteúdo binário em blocos `CDF2` e grava durações no `manifest.cdf`        |
| `--stateless`        | Usa nomes `cdf1_` sem `manifest.cdf` (nomes ficam maiores que os originais)                        |
| `--dry-run`          | Simula e exibe o preview sem modificar nenhum arquivo no disco                                     |
| `--include-root`     | Cifra/decifra também o nome da própria pasta raiz passada no comando                               |
| `--clean-junk`       | Remove `desktop.ini`, `Thumbs.db` e `.DS_Store` em vez de apenas ignorá-los                        |
| `--allow-long-paths` | Permite renomear caminhos `>= 255` caracteres no Windows usando prefixo `\\?\`                     |
| `--key <chave>`      | Informa a chave manualmente sem precisar ler do `.env`                                             |
| `--file-key <chave>` | Informa uma chave separada para o conteúdo `CDF2`                                                  |

---

## Observações importantes no Windows

- **Limite de 255/260 caracteres (`MAX_PATH`):** no modo padrão (`c2_`), cada pasta e arquivo tem sempre **19 caracteres minúsculos** (`c2_` + 16 chars em Base32), o que reduz drasticamente o tamanho do caminho mesmo em cursos profundos e evita problemas de _case-insensitivity_ no NTFS.
- Ainda assim, o script faz um _preflight check_ antes de renomear qualquer item. Caso o caminho raiz do curso já seja muito longo e algum arquivo atinja 255+ caracteres:
  1. Mova a pasta temporariamente para um caminho curto (ex: `H:\c\`) antes de cifrar e subir; ou
  2. Passe `--allow-long-paths` (funciona normalmente no NTFS e para upload via navegador ou `rclone`; apenas o Windows Explorer pode reclamar ao arrastar pastas com mais de 260 caracteres).
- **Idempotência:** se você adicionar uma aula nova na pasta e rodar `--encrypt` (com ou sem `--files`) novamente, o script ignora o que já está cifrado e processa apenas os itens novos.
