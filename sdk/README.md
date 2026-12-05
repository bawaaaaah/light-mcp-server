# SDK de scripts

Deux clients minces, **sans dépendance**, sur l'API HTTP du serveur. Toute action passe par la même couche de commandes que l'interface, les outils MCP et les adresses OSC : un script ne contourne jamais les droits, les règles ni l'exclusivité.

- **Liste des commandes et de leurs arguments** : `npm run light -- commands`, ou la description OpenAPI `GET /api/plugins/light/openapi.json` (avec le jeton).
- **Jeton** : connexion par PIN ou par mot de passe (le rôle s'applique), ou jeton maître (`npm run light -- token`) pour un script de confiance sur la machine.

## TypeScript (Node ≥ 22 ou navigateur)
```ts
import { LightClient } from "@bawaaaaah/light-mcp-server/sdk"; // installé depuis GitHub Packages
// dans le dépôt : import { LightClient } from "./src/sdk/index.js";

const light = await LightClient.login("http://localhost:8790", "1234");
// un compte à mot de passe : LightClient.loginWithPassword(url, "identifiant", motDePasse), le mot de passe lu hors du script
await light.call("look.go", { id: "auto-joie" });
const stop = light.subscribe("light:song", (s) => console.log("section", s));
const result = await light.call("selftest.run", { cadence: true });
```
Les types du show (`Look`, `Song`, `Mapping`…) sont réexportés depuis le serveur.

## Python (3.9 +, bibliothèque standard)
```python
from light_client import LightClient

light = LightClient.login("http://localhost:8790", "1234")
# un compte à mot de passe : LightClient.login_with_password(url, "identifiant", mot_de_passe)
light.call("look.go", id="auto-joie")
print(light.call("selftest.run", cadence=True))
```
`python3 sdk/python/light_client.py http://localhost:8790 <pin> [--cadence]` lance l'auto-test et rend un code de sortie utilisable dans un banc de test (0 = tout va bien).

## Son PIN ou son mot de passe
`changeOwnSecret(kind, valeur, actuel)` (Python : `change_own_secret`) pose le PIN ou le mot de passe du compte connecté, `kind` valant `"pin"` ou `"password"` ; `null` (`None`) le retire. `actuel`, le secret que le compte a déjà, est obligatoire dès qu'il en a un (400 sans lui, 403 s'il est faux, 429 après trop d'essais). Les sessions restent ouvertes. Ne pas écrire un secret dans le script.

## Erreurs
`LightError` porte le statut HTTP : 400 arguments invalides, 401 jeton, PIN ou mot de passe refusé, 403 droit manquant, 404 commande inconnue, 422 la commande a échoué.

## Transfert d’une installation

Avec le droit `auth:admin`, `installationInventory()` en TypeScript (`installation_inventory()` en Python)
liste les éléments exportables et leurs dépendances. Passe les clés choisies à
`exportInstallation(selected)` ou `export_installation(selected)` pour récupérer les octets de
l’archive `.lightinstall`. L’export peut chiffrer les secrets sélectionnés avec un mot de passe.

`importInstallation(archive, options)` ou `import_installation(archive, options=...)` donne
par défaut un aperçu des ajouts, conflits et retraits. Pour appliquer, passe `dryRun: false` en
TypeScript ou `dry_run=False` en Python. La fusion est le mode par défaut. L’option
`importSecrets` autorise les secrets sélectionnés. Si ces secrets sont chiffrés, fournis aussi le
mot de passe.
