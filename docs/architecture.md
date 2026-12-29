# Architecture

## Principes
1. **Calquée sur [wing-mcp-server](https://github.com/bawaaaaah/wing-mcp-server)** : un cœur générique (`src/core` : config, event bus, hub WebSocket, passerelle MCP HTTP + stdio, extensions) et un plugin métier (`src/plugins/light`).
2. **Une seule couche de commandes.** UI web, MIDI, OSC, MCP, timeline des chants, CLI et SDK appellent **les mêmes commandes**. Chaque commande :
   - valide ses paramètres (zod) ;
   - vérifie les droits du rôle ;
   - modifie l'état et publie sur l'EventBus (topics WS, retour MIDI, journal) ;
   - s'inscrit à l'undo.
3. **Réutiliser avant d'écrire.** Toute nouvelle fonctionnalité réutilise les commandes, sélecteurs, utilitaires et schémas existants. Pas de duplication : c'est une règle explicite pour les agents qui implémentent.
   - L'interface web **importe** les modules purs du serveur (sans zod, sans `say`, sans entrée-sortie) plutôt que de les recopier : géométrie des zones (`venue/zone-geometry.ts`), direction du faisceau (`venue/beam-direction.ts`), dossiers de looks (`show/folders.ts`), noms (`venue/names.ts`). Un module que le web importe reste pur ; Vite n'embarque rien de Node (décision du 2026-11-16, T43).
4. **Le moteur ne dépend pas de l'UI.** La sortie DMX continue si l'UI, le WebSocket ou un plugin tombe. Un watchdog surveille le tick.

## Stack
Node ≥ 22.6, TypeScript ESM, Express 5, `ws`, `@msgpack/msgpack`, zod (+ `zod-to-json-schema`), `@modelcontextprotocol/sdk`, `@julusian/midi` (MIDI natif), une lib RTP-MIDI et une lib OSC. Tests avec Mocha + Chai, lint ESLint. Front en Vite + React + TypeScript (workspace npm `web/`, installé par le `npm install` de la racine), `react-grid-layout`, i18n FR/EN.

## Arborescence cible
```
src/
  index.ts                     # bootstrap(): machine config → EventBus → extensions → LightPlugin → McpRuntime
  cli/                         # CLI headless `light` (voir specs/data-cli-sdk.md)
  core/                        # générique (repris de wing)
    plugin.ts, config-store.ts, env.ts, event-bus.ts, health.ts, http-errors.ts
    auth/                      # rôles, utilisateurs (PIN ou mot de passe, clés), liens de partage, tickets WS
    ws-hub.ts, ws-codec.ts, ws-rest.ts
    mcp-gateway-server.ts, mcp-runtime.ts, mcp-server-factory.ts, stdio-endpoint.ts, tool-catalogue.ts
    extensions/                # chargement des plugins (manifeste, apiVersion, permissions, secrets)
    lang.ts                    # langue de la réponse : say(fr, en), en-tête x-light-lang de l'interface, français par défaut
  plugins/light/
    light-plugin.ts            # racine de composition : construit et câble les pièces dans un ordre fixe
    light-config.ts            # schéma de la config machine du plugin et ConfigCell, seul chemin d'écriture (accès par section)
    mcp-prompts.ts, mcp-resources.ts   # prompts, instructions et ressources MCP (adaptateurs, à côté de registerTools)
    wiring/                    # câblage du constructeur par rôle : MIDI, intentions et couleurs, journal d'activité, DJ/AbleSet/Link, publications par trame, sauvegarde auto
    commands/                  # couche de commandes unique (show-lint.ts : les contrôles de show.lint)
    data/                      # stores machine / lieu / show, format dossier, archive .lightshow, migrations
    output/                    # artnet, artnet-discovery, sacn, output-router
    venue/                     # fixtures (schéma OFL, imports OFL/.qxf), patch, stage, canvas (canevas et rendu)
    engine/                    # dmx-engine, merger, programmer, attributes
    show/                      # show joué : runtime.ts (looks, fondus, niveaux, rendu), motion-controller.ts (couche Mouvement), frozen-heads.ts (verrou des lyres), motion-summary.ts (résumé du verrou), colour-layer.ts (couleurs à la main)
    groups/                    # objet Groupe unifié (master, exclusif, limites, presets inclus ou exclus)
    rules/                     # règles et masque final
    functions/                 # looks, techniques (pas), effets (formes d'onde), cue stacks, collections, matrices
    timing/                    # easing, durées fixe/musicale, horloge tempo
    presets/                   # palettes, presets, presets automatiques, import et reconstruction .qxw
    songs/                     # chants, grille, timeline, setlist, exports conduite et planche
    midi/                      # hub, sources (local, Web MIDI, RTP), mapping, registre de notes, feedback, clock
    osc/                       # serveur OSC, table d'adresses, /light/help
    ableton/                   # export MIDI Effect Rack, générateur de Live Set
    dashboards/
    knowledge/                 # base de connaissances couleur (générique ; contenu privé via plugin)
    notes/
    selectors/, proposals/, preview/, describe/, log/, safety/, lint/, selftest/
    live-topics.ts, http-routes/, tools/   # tools = outils MCP
sdk/                           # SDK de scripts (TS) ; API HTTP documentée pour Python
web/
  src/ws/client.ts, src/i18n/, src/pages/, src/widgets/
test/
data/                          # EXCLU de git (machine, lieux, shows, plugins privés, secrets)
examples/                      # lieu et show d'exemple, neutres
docs/
```

## Données : trois couches
| Couche | Contenu | Emplacement |
|---|---|---|
| **Machine** | interfaces réseau, IP Art-Net, ports et profils d'entrées MIDI, transports MCP, rôles, PIN et mots de passe | `data/machine/` |
| **Lieu** | patch, fixtures, scène, canevas et rendu, règles du lieu | `data/venues/<id>/` |
| **Show** | looks, techniques, palettes, presets, chants, setlists, groupes, mappings MIDI/OSC, registre de notes, dashboards, notes | `data/shows/<id>/` |

- Un show **référence** un lieu et ne contient jamais d'IP ni de port.
- Plusieurs shows d'un même lieu partagent le patch : **aucun repatch**.
- Format : un **dossier de fichiers texte** (un fichier par objet, ordre de clés stable, diff-able dans git).
- Pour sauvegarder ou transporter : une **archive `.lightshow`**, téléchargeable et rechargeable dans l'UI.
- `schemaVersion`, migrations testées, backup avant chaque migration et rotation des sauvegardes.
- Détails : [specs/data-cli-sdk.md](specs/data-cli-sdk.md).

## Protocole WebSocket (repris de wing)
- Endpoint `/api/ws`, ticket via `POST /api/auth/ws-ticket` (30 s, usage unique). Le ticket porte le rôle.
- Sous-protocoles `light.control.v1.{msgpack|json}` et `light.stream.v1.{msgpack|json}`.
- Enveloppe `{t, id?, topic?, data?}` avec les types `hello | sub | unsub | ack | evt | req | res | err`. `req` et `res` relaient les routes REST, corrélées par `id`. Le `hello` porte `connection`, l'id de la connexion donné par le serveur. Une requête `req` passée par cette connexion la porte **sur le flux rejoué** (`wsConnectionOf(req)`, jamais un en-tête ni un argument : aucun client HTTP ne peut s'en réclamer), et un plugin apprend sa fermeture (`McpPlugin.liveConnectionClosed`), sauf à l'arrêt du serveur. Une reconnexion nomme la connexion perdue dans l'adresse (`previous=<id>`) : acceptée pour le même credential et le même canal, elle est fermée aussitôt et le `hello` le dit (`resumed`) ; sinon elle est ignorée. Un plugin peut déclarer des routes « à pertes » (`McpPlugin.liveLossyRoutes`, le relais Web MIDI) : leurs `req` ont leur propre seau par connexion, et au-delà sont jetées (réponse 429, `liveRequestDropped`) au lieu de fermer la connexion (4429) ; le seau commun reste pour tout le reste. Un **plafond dur** vaut pour ces routes, car chaque message est reçu et décodé avant tout contrôle de droit : tous comptent, jetés ou non, et au-delà de **dix fois le débit et la réserve** de la route (jamais moins de 4 000 par seconde et 8 000 de réserve, quel que soit le débit réglé), la connexion est fermée (4429). Un plugin peut lever ce plafond (`liveLossyLimits().uncappedFlood`, réglage de la machine du [relais Web MIDI](specs/midi.md), désactivé par défaut) : les messages en trop sont alors seulement jetés. Côté navigateur, `Channel.request` n'envoie une `req` que « en ligne » et la refuse sinon (jamais de file), `Channel.reconnect` relance la connexion, et `Channel.state` dit `online`, `connecting` (la première fois) ou `reconnecting`.

| Topic | Canal | Contenu |
|---|---|---|
| `light:state` | control | playbacks actifs, groupes et niveaux, blackout, freeze |
| `light:nodes` | control | nodes Art-Net et sACN détectés |
| `light:show` | control | modifications du show et du lieu |
| `light:dashboards` | control | dashboards, dashboard actif |
| `light:midi` | control | ports détectés, entrées surveillées, moniteur, learn |
| `light:tempo` | control | BPM, source, horloge reçue ou absente, phase |
| `light:song` | control | chant et section courants, position |
| `light:rules` | control | bornages appliqués et leur provenance |
| `light:conflicts` | control | conflits entre looks actifs |
| `light:auth` | control | session et rôle |
| `light:command` | control | chaque commande qui a changé quelque chose : nom, origine, objet visé, réussite, ce qu'elle change (`changes`, domaines de `commands/domains.ts` : les écrans relisent sur eux, T45) ; ses arguments seulement s'ils sont courts (≤ 2 Kio : un import porte tout un workspace) ; jamais l'auteur (le journal d'activité, avec son droit, le donne) |
| `light:glide` | control | faders lissés en chemin : `{ groups, faders, gm? }`, la valeur envoyée de chacun, ≤ 25 Hz pendant un glissement, puis un message vide ([groups-masters](specs/groups-masters.md) § Lissage) |
| `light:motion` | control | pourquoi chaque lyre est là (couche, propriétaire, glissement, masqués, relâchés, position envoyée, repos : le rapport de `position.list`), au changement seulement (repos et nom des looks compris), au plus un message par 100 ms, construit à son départ ; pas un flux de positions ([moteur](specs/engine-effects-timing.md) § Couche Mouvement) |
| `light:parked` | control | les canaux forcés depuis la console DMX, par univers (`{ universes: { "1": { "10": 200 } } }`, les univers sans forçage omis) : au changement (`dmx.set`, `dmx.release`, tout relâcher) et une fois à chaque abonnement ; la console l'affiche, quel que soit le client qui a forcé |
| `light:dmx` | stream | `params.universes`, 512 octets par univers, ≤ 25 Hz par client, envoyé seulement s'il y a un changement |
| `light:fx-preview` | stream | aperçu d'un effet en cours d'édition |

## Pipeline du moteur (tick ≈ 44 Hz, horloge injectable)
1. **Sources** : programmer (priorité max), puis playbacks actifs (looks, techniques, effets, cue stacks, matrices), puis valeurs par défaut.
2. **Fusion** : HTP pour l'intensité, LTP horodaté pour le reste, priorité par playback. Les effets sont absolus ou relatifs.
3. **Groupes** : masters proportionnels en cascade jusqu'au grand master, mute, flash, limites de groupe ([groups-masters](specs/groups-masters.md)).
4. **Blackout, freeze, flash.**
5. **Masque de règles** : max et plages, capabilities interdites, zones protégées, drapeaux de section ([rules-limits](specs/rules-limits.md)).
6. **Conversion attribut → DMX** selon le patch, puis buffers d'univers, puis `output-router`.

Dans le code, le rendu d'un show est `ShowRuntime.render` (`plugins/light/show/runtime.ts`) : `compose` enchaîne des étapes nommées, dans cet ordre — fondus finis retirés, looks en sortie, looks qui partent sous un fondu enchaîné, looks qui jouent, couleurs appliquées à la main (`ColourLayer`, `show/colour-layer.ts`), couche Mouvement (`MotionController`, `show/motion-controller.ts` : positions manuelles, positions nommées, cibles, parcours, tenues), intensités, `venue.toDmx`, faders de canaux —, puis le masque des règles. Le verrou des lyres (où chaque lyre est figée, son écriture dans show.json) est `FrozenHeads` (`show/frozen-heads.ts`), tenu par `MotionController`. La garde (`ShowRuntime.guard`, après la console DMX) envoie les resets volontaires, réécrit les lyres figées en dur (`FrozenHeads.freezeHard`), borne aux butées utiles (`MotionController.boundToStops`), puis applique les règles verrouillées, les vitesses et les zones interdites. Ces modules ne lisent le runtime que par une interface étroite (`ColourHost`, `MotionHost`, `FrozenHeadsHost`) ; les méthodes publiques restent sur `ShowRuntime`, qui leur délègue. Un test de référence (`test/plugins/light/runtime-golden.test.ts`) compare chaque trame des deux univers à des empreintes enregistrées.

## Authentification et rôles
- **Rôles** (droits : pages, dashboards, widgets, commandes ; types : admin du lieu, régisseur, bénévole limité, lecture seule) et **utilisateurs nommés** : chacun a un rôle, **au plus un secret** (un PIN ou un mot de passe) et, en option, des **clés de sécurité** (WebAuthn : YubiKey, passkeys ; `core/passkeys.ts`, repris de wing). L'administrateur les crée, renomme, désactive (ses sessions se ferment) ou supprime dans Réglages, et y règle les **droits de chaque rôle** et ses dashboards visibles ; les rôles de base restent toujours (même si la liste enregistrée est vide), l'administrateur garde tous les droits. Les anciens PIN par rôle deviennent, au chargement, un utilisateur par rôle. Une clé ne marche que par `localhost` ou l'adresse publique HTTPS ; sur une IP du réseau local, le PIN ou le mot de passe reste.
- **Jeton maître** (`server.authToken` de `data/machine/config.json`, créé au premier démarrage) : droits d'administrateur, pour les clients MCP, la CLI et l'écran de connexion (choix par défaut). L'app de barre de menus ouvre l'interface avec `#token=<jeton>`.
- **PIN ou mot de passe** : un utilisateur a au plus l'un des deux ; enregistrer l'un supprime l'autre. Les deux sont hachés en **scrypt** (sel par secret, comparaison à temps constant), jamais renvoyés ni journalisés. Un **PIN** fait 4 à 8 chiffres et n'appartient qu'à un utilisateur ; un **mot de passe** fait 8 à 128 caractères, est normalisé (Unicode NFC : un clavier de tablette et un clavier d'ordinateur ne composent pas toujours pareil) et n'a pas à être unique. À l'écran, le champ d'un PIN est de type mot de passe avec `inputmode="numeric"` (clavier à chiffres) et ne garde que les chiffres.
- **Connexion** : `POST /api/auth/login { pin, user? }` ou `{ password, user }` (l'un des deux, jamais les deux ; `user` obligatoire avec un mot de passe). `pin` ne se compare qu'aux PIN et `password` qu'aux mots de passe. L'écran de connexion liste les utilisateurs qui ont un secret (`GET /api/auth/login-users` : nom, identifiant et sorte de secret) ; la sorte du compte choisi détermine le champ, et seul ce compte est essayé.
- **Essais ratés** : **5 par minute et par adresse**, tous comptes confondus, puis 429, même avec le bon secret. Une réussite n'efface que les échecs **visant le compte qui vient de réussir** (sinon son propre secret rachèterait sans fin des essais sur celui d'un autre) ; les échecs sans compte désigné (PIN seul, utilisateur inconnu) ne s'effacent qu'avec la minute. Aucun compteur ne bloque un compte pour les autres adresses.
- **Changer le sien** (`PUT /api/auth/me/pin`, `/api/auth/me/password`, valeur vide pour le retirer ; la route de l'administrateur sur son propre compte suit la même règle) : un compte qui a un secret donne l'**ancien** (`current`), pour le changer comme pour le retirer ; un compte sans secret (clé seule) en pose un sans lui. Réponses : 400, nouvelle valeur mal formée (rien n'est vérifié) ou `current` absent (la liste de connexion dit déjà que le compte a un secret) ; 403 (pas 401 : la session reste), ancien secret faux ; 409, PIN déjà pris, donné **seulement une fois l'ancien prouvé**. Un ancien secret faux compte deux fois : dans les essais de connexion de l'adresse, visant ce compte, et contre le compte toutes adresses confondues (5 par minute) ; au-delà, 429 avant toute comparaison. Un ancien secret juste n'efface que les échecs de connexion de l'adresse visant ce compte. Choisir un PIN disant si un autre compte l'a déjà (un mot de passe ne dit rien des autres), chaque nouvelle valeur bien formée, des deux sortes, acceptée ou refusée, compte aussi, **5 par minute et par compte, et 5 par minute et par adresse**, sous des compteurs qu'aucun succès ne rend et qui ne ferment pas la connexion. Les sessions ouvertes ne sont pas fermées. L'administrateur règle le secret **d'un autre** sans l'ancien (`PUT /api/auth/users/:id/pin` ou `/password`), tout comme le jeton maître et la CLI `light pin` et `light password` (mot de passe demandé sans écho, ou lu sur l'entrée standard ou dans un fichier, jamais en argument), qui passe par le serveur s'il tourne. SDK : `LightClient.login(url, pin)`, `LightClient.loginWithPassword(url, user, password)`, `changeOwnSecret(kind, value, current)` (Python : `change_own_secret`).
- **Sessions** (PIN, mot de passe ou clé) : gardées dans `server.sessions` de `data/machine/config.json` par **empreinte** SHA-256 (le fichier ne contient aucun jeton utilisable), si bien qu'un redémarrage du serveur ne déconnecte aucune tablette. Une session inutilisée 12 h se termine ; une session qui sert est prolongée de 12 h quand la moitié est passée (une journée de service ne finit jamais sur une session expirée). Fermer la session, désactiver ou supprimer l'utilisateur la termine aussi après redémarrage. Côté interface, un refus de la session (401) ramène à l'écran de connexion avec la raison ; une erreur réseau ou un 502 du proxy au chargement (serveur en redémarrage) **garde** la session : « Serveur injoignable », nouvel essai toutes les 2 s ; et une liaison coupée plus de 3 s s'annonce par un bandeau rouge, plein écran compris, jusqu'à son retour.
- **Clés** : `/api/auth/passkeys/*` (connexion publique ; ajout et retrait pour soi, ou pour tous avec `auth:admin`). Une connexion par clé ouvre une session de l'utilisateur, jamais le jeton maître.
- **OAuth** (`core/oauth.ts`, avec `server.publicUrl`) : jetons propres à chaque client, valables sur `/mcp` seulement, avec le rôle de qui a autorisé ; la page d'autorisation demande le jeton maître ou une clé, ni PIN ni mot de passe. **Supprimer un utilisateur** révoque ses autorisations OAuth (jetons et codes en attente) : un nouvel utilisateur du même identifiant n'en reçoit rien. Un **lien de partage** `#user=<identifiant>&pin=<PIN>` (comptes à PIN seulement : un mot de passe ne va jamais dans un lien ni une URL) connecte d'un clic ; le fragment n'est jamais envoyé au serveur.
- **Autorisation des essais physiques T39** : le fournisseur interne vérifie les droits demandés sur une session nominative (PIN, mot de passe ou clé), en HTTP comme en WebSocket. Pour le jeton maître partagé, il exige l’identité de connexion créée par le serveur WebSocket. La CLI au jeton maître en HTTP et les jetons OAuth de MCP restent hors de ce périmètre. Le moteur peut relire cette autorisation sans prolonger la session. Un changement de politique, une déconnexion ou une restauration des comptes invalide l’autorisation précédente.
- **Journal d'activité** (`plugins/light/activity.ts`, commande `activity.list`, droit `show:write`) : chaque commande qui change quelque chose, avec **qui** (nom de l'utilisateur, « jeton maître », client IA ; porté par le contexte de commande) et **d'où** (interface, MIDI, OSC, MCP, chant), l'objet visé et la réussite ; 500 lignes, la dernière semaine gardée d'un redémarrage à l'autre (`data/machine/activity.json`, écrit au plus toutes les 5 s quand il a changé), une rafale du même appelant sur le même objet fusionnée en une ligne avec son compte. Une ligne qui a modifié un look, un groupe, un fader de canaux ou un dashboard porte `undo` : ce que `history.undo` reprend.
- **Jeton côté navigateur** : dans `sessionStorage` (l'onglet) ; sur choix explicite à la connexion (« Rester connecté sur cet appareil »), aussi dans `localStorage`, pour une tablette de scène dont l'application d'écran d'accueil est fermée par le système. « Quitter » et un refus de la session l'effacent des deux.
- **Aucune page ne se laisse encadrer** par un autre site (`X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, plus `X-Content-Type-Options: nosniff`) : une page piégée ne peut pas déguiser un clic sur les commandes ou sur la page d'autorisation OAuth. Le serveur les envoie lui-même, proxy ou pas.
- Les droits s'appliquent à **l'UI, au WS, au MCP (token par rôle) et à l'OSC** (liste d'IP autorisées ou mot de passe).
- **Réseau** : `server.port` (8790) et `server.host` (`0.0.0.0`, toutes les interfaces ; `127.0.0.1` derrière un reverse proxy sur la même machine). Ordre : option `--port`/`--host`, puis `PORT`, puis le fichier. `server.publicUrl` : l'adresse publique, dont l'origine peut ouvrir le WebSocket. `server.trustProxy` : nombre de proxys devant le serveur, ou liste de leurs adresses (adresses ou réseaux CIDR : seule une requête venue de l'une d'elles peut nommer son client) ; l'adresse du client (limite des essais de connexion, lecteur d'un lien de téléchargement) se lit alors dans `X-Forwarded-For`.
- **Comptes nominatifs** (fait) : utilisateurs nommés avec un PIN ou un mot de passe, des clés de sécurité (passkeys) en option, journal d'activité par personne ; **liens de partage** (utilisateur + PIN) et leur **QR code** (Réglages, sur demande : il contient le PIN).

## Déploiement et dimensionnement
- **Référence v1 : natif sur le Mac de régie** (CoreMIDI, bus IAC, même machine qu'Ableton).
  - Une **app de barre de menus** (`macos/`, reprise de wing-mcp-server) lance `node dist/cli/main.js serve` comme enfant, le relance s'il plante et le recompile ; quitter l'app arrête le serveur.
  - Sur un PC Windows, la même app vit dans la **zone de notification** (`windows/`, C# compilé par le `csc.exe` du .NET Framework, sans SDK). Faute de SIGTERM, elle arrête le serveur en fermant son entrée standard (`LIGHT_STOP_ON_STDIN_CLOSE=1`) : le serveur ne survit donc jamais à l'app, et rien n'est repris par `menubar.pid`.
- **Serveur distant** : Linux, Raspberry Pi (profil léger) et image Docker multi-arch, alimentés en **RTP-MIDI**.
  - Attention : Docker sur Mac ne voit ni CoreMIDI ni le bus IAC.
  - Attention : Web MIDI est absent de Safari et de l'iPad.
- **Dimensionnement** : 16 univers, 5 écrans ou plus.
- **Budgets** : MIDI → DMX < 10 ms ; aucune trame perdue ; stream DMX par univers et par client.

## Plugins
Voir [specs/plugins.md](specs/plugins.md). Le plugin `light` utilise lui-même les points de contribution. Les plugins privés vivent dans `data/plugins/`.

## Vérification (stratégie)
- Tests unitaires des codecs : ArtDmx, ArtPoll et ArtPollReply, E1.31, MIDI, OSC, enveloppe WS, `.adg`.
- Moteur déterministe (horloge injectée), faux node Art-Net en process, tests de migrations.
- **Selftest de bout en bout** : injection MIDI, relecture DMX, cadence, exclusivité. C'est le critère de la v0 ([roadmap](roadmap.md)).
- Tests manuels : vrai node ou Wireshark (filtre `artnet`), Ableton (clock, SPP, racks), MCP Inspector.
