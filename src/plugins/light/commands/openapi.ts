/**
 * OpenAPI 3.0 description of the HTTP API (docs/specs/data-cli-sdk.md, « SDK »), generated from the
 * command registry: one POST route per command, its arguments' JSON schema, its right and whether
 * it writes. Scripts in any language (Python included) can be written against it.
 */
import { z } from "zod";
import type { SecretKind } from "../../../core/input-limits.js";
import { InstallOptionsSchema } from "../data/install-plan.js";
import { oscAddress } from "../osc/server.js";
import { INSTALL_UPLOAD_TYPE } from "../data/install-wire.js";
import { allowsOrigin, type CommandDef } from "./registry.js";

const ERROR = { type: "object", properties: { ok: { type: "boolean", enum: [false] }, error: { type: "string" }, detail: {} }, required: ["error"] };

/** PUT /api/auth/me/{kind}: the signed-in user's own secret, the one held now required. */
function ownSecret(kind: SecretKind): Record<string, unknown> {
  const pin = kind === "pin";
  const secret = { type: "string", format: "password", writeOnly: true };
  return { put: {
    operationId: pin ? "changeOwnPin" : "changeOwnPassword",
    summary: `Poser ou retirer (valeur vide) son ${pin ? "PIN" : "mot de passe"} ; il remplace ${pin ? "le mot de passe" : "le PIN"}. current : le secret actuel, obligatoire si le compte en a un`,
    tags: ["auth"],
    requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: [kind], properties: { [kind]: secret, current: secret } } } } },
    responses: {
      "204": { description: "enregistré ; les sessions restent ouvertes" },
      "400": { description: "valeur mal formée, secret actuel manquant, ou jeton maître (pas de compte)" },
      "401": { description: "jeton manquant ou invalide" },
      "403": { description: "secret actuel incorrect" },
      ...(pin ? { "409": { description: "PIN déjà pris" } } : {}),
      "429": { description: "trop d'essais" },
    },
  } };
}

export function openApiDocument(commands: CommandDef[], version: string): Record<string, unknown> {
  const binary = { type: "string", format: "binary" };
  const paths: Record<string, unknown> = {
    "/api/auth/login": {
      post: {
        operationId: "login",
        summary: "Connexion par PIN ou mot de passe (l'un des deux ; user obligatoire avec password) : renvoie un jeton (Bearer) et le rôle",
        security: [],
        tags: ["auth"],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { pin: { type: "string" }, password: { type: "string", format: "password" }, user: { type: "string" } } } } } },
        responses: { "200": { description: "jeton et rôle", content: { "application/json": { schema: { type: "object", properties: { token: { type: "string" }, role: { type: "object" } } } } } }, "401": { description: "PIN ou mot de passe incorrect" }, "429": { description: "trop d'essais" } },
      },
    },
    "/api/auth/me/pin": ownSecret("pin"),
    "/api/auth/me/password": ownSecret("password"),
    "/api/plugins/light/state": { get: { operationId: "state", summary: "État : blackout, veille, univers, autres consoles", tags: ["light"], responses: { "200": { description: "état" }, "401": { description: "jeton manquant ou invalide" } } } },
    "/api/plugins/light/archive": {
      get: { operationId: "archiveDownload", summary: "Sauvegarde .lightshow du show (et du lieu, sauf venue=0)", tags: ["light"], parameters: [{ name: "venue", in: "query", schema: { type: "string", enum: ["0", "1"] } }], responses: { "200": { description: "Archive .lightshow (ZIP)", content: { "application/octet-stream": { schema: binary } } }, "403": { description: "droit requis : show:write" } } },
      post: { operationId: "archiveRestore", summary: "Restaure une sauvegarde .lightshow (copie de l'existant d'abord) ; dryRun=1 : aperçu sans rien écrire ; fixtures : sort des définitions .qxf de l'archive", tags: ["light"], parameters: [{ name: "dryRun", in: "query", schema: { type: "string", enum: ["1"] } }, { name: "fixtures", in: "query", schema: { type: "string", enum: ["missing", "replace", "none"], default: "missing" } }], requestBody: { required: true, content: { "application/zip": { schema: { type: "string", format: "binary" } } } }, responses: { "200": { description: "restauré" }, "400": { description: "archive illisible" } } },
    },
  };
  const access = { "401": { description: "Jeton manquant ou invalide" }, "403": { description: "Droit auth:admin requis" }, "400": { description: "Requête refusée", content: { "application/json": { schema: ERROR } } } };
  const metadata = { tags: ["install"], "x-right": "auth:admin" };
  const exported = commands.find((command) => command.name === "install.export");
  if (exported) {
    paths["/api/plugins/light/install/export"] = { post: {
      ...metadata, "x-read-only": Boolean(exported.readOnly), operationId: "downloadInstallation", summary: "Télécharger les éléments cochés dans une archive .lightinstall",
      requestBody: { required: true, content: { "application/json": { schema: z.toJSONSchema(exported.schema, { target: "openapi-3.0", io: "input" }) } } },
      responses: { ...access, "200": { description: "Archive .lightinstall (ZIP)", content: { "application/octet-stream": { schema: binary } } } },
    } };
  }
  for (const operation of ["preview", "apply"]) {
    if (!commands.some((command) => command.name === "install." + operation)) continue;
    const preview = operation === "preview";
    const options = z.toJSONSchema(InstallOptionsSchema, { target: "openapi-3.0", io: "input" });
    const structure = {
      type: "object", required: ["ok", "result"], properties: {
        ok: { type: "boolean", enum: [true] },
        result: { type: "object", required: ["items", "rows", "warnings", "errors", "encrypted"], properties: {
          items: { type: "array", items: { type: "object" } },
          rows: { type: "array", items: { type: "object", properties: { key: { type: "string" }, target: { type: "string" }, status: { type: "string", enum: ["new", "identical", "different", "removed"] }, selected: { type: "boolean" } } } },
          warnings: { type: "array", items: { type: "string" } }, errors: { type: "array", items: { type: "string" } }, encrypted: { type: "boolean" },
          ...(preview ? {} : { backup: { type: "string", description: "Chemin de la copie préalable si des données ont changé" } }),
        } },
      },
    };
    paths["/api/plugins/light/install/" + operation] = { post: {
      ...metadata, "x-read-only": preview, operationId: preview ? "previewInstallationUpload" : "applyInstallationUpload",
      summary: preview ? "Comparer une archive à l’installation" : "Restaurer les éléments sélectionnés après sauvegarde",
      requestBody: { required: true, description: "Format encadré : longueur des options JSON UTF-8 sur 4 octets non signés en big-endian, puis ces octets JSON, puis le ZIP. Un ZIP brut accepte les options en en-tête.", content: {
        [INSTALL_UPLOAD_TYPE]: { schema: binary, "x-options-schema": options }, "application/zip": { schema: binary },
      } },
      parameters: [
        { name: "x-light-install-options", in: "header", schema: { type: "string" }, description: "ZIP brut : JSON des options encodé avec encodeURIComponent." },
        { name: "x-light-install-password", in: "header", schema: { type: "string", writeOnly: true }, description: "Mot de passe facultatif des secrets, encodé avec encodeURIComponent." },
      ],
      responses: { ...access, "200": { description: preview ? "Comparaison sans écriture" : "Résultat de la restauration", content: { "application/json": { schema: structure } } } },
    } };
  }
  for (const c of commands) {
    const { $schema: _ignored, ...schema } = z.toJSONSchema(c.schema, { target: "openapi-3.0", io: "input", reused: "inline", unrepresentable: "any" }) as Record<string, unknown>;
    const adapters: string[] = [];
    if (allowsOrigin(c, "mcp")) adapters.push(`MCP : \`light_${c.name.replace(/\./g, "_")}\``);
    if (allowsOrigin(c, "osc")) adapters.push(`OSC : \`${oscAddress(c.name)}\``);
    paths[`/api/plugins/light/commands/${c.name}`] = {
      post: {
        operationId: c.name.replace(/[._](\w)/g, (_m, ch: string) => ch.toUpperCase()),
        summary: c.title,
        description: `${c.description}\n\nDroit : \`${c.right}\`${c.readOnly ? " · lecture seule" : ""}. ${adapters.join(", ")}.`,
        tags: [c.name.split(".")[0]],
        ...(c.origins ? { "x-origins": c.origins } : {}),
        "x-right": c.right,
        "x-read-only": Boolean(c.readOnly),
        requestBody: { required: true, content: { "application/json": { schema } } },
        responses: {
          "200": { description: "résultat", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, result: {} } } } } },
          "400": { description: "arguments invalides", content: { "application/json": { schema: ERROR } } },
          "403": { description: "droit manquant", content: { "application/json": { schema: ERROR } } },
          "404": { description: "commande inconnue", content: { "application/json": { schema: ERROR } } },
          "422": { description: "la commande a échoué (look inconnu, règle…)", content: { "application/json": { schema: ERROR } } },
        },
      },
    };
  }
  return {
    openapi: "3.0.3",
    info: { title: "light-mcp-server", version, license: { name: "MIT", url: "https://opensource.org/licenses/MIT" }, description: "Toutes les actions du serveur lumière : la même couche de commandes que les outils MCP et les adresses OSC. Jeton : `POST /api/auth/login` (PIN ou mot de passe) ou le jeton maître (`light token`)." },
    servers: [{ url: "http://localhost:8790" }],
    security: [{ bearer: [] }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    paths,
  };
}
