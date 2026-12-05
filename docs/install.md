# Installation et premiers pas

## 1. Installer
### Sur le Mac de régie (référence v1)
```bash
git clone <dépôt> light-mcp-server && cd light-mcp-server
npm install
npm install-scripts approve esbuild @julusian/midi @serialport/bindings-cpp && npm rebuild esbuild @julusian/midi @serialport/bindings-cpp   # npm ≥ 12
npm run build
```
Le MIDI local passe par CoreMIDI : bus IAC, contrôleurs USB, et sessions réseau du Mac.

### Sur un serveur distant (Linux, Raspberry Pi, Docker)
```bash
docker compose up -d --build      # réseau hôte, données dans ./data
```
- Le MIDI arrive en **RTP-MIDI** : session intégrée sur le port 5004, à ajouter depuis le Mac (voir § 4).
- Sous Linux sans Docker, le MIDI USB local demande le séquenceur ALSA : `sudo modprobe snd-seq`.

## 2. Démarrer
```bash
npm run light -- pin regisseur 1234     # PIN d'un utilisateur (un nom de rôle crée l'utilisateur de ce rôle)
npm run light -- password regisseur     # ou un mot de passe à la place, demandé sans écho
npm start                               # ou npm run serve en développement
```
- Interface : `http://<machine>:8790`. On entre avec le **jeton** (`npm run light -- token`) ou, en dessous, avec le **PIN ou le mot de passe** d'un utilisateur choisi dans la liste. Un administrateur crée dans **Réglages** des **liens de partage** (utilisateur + PIN) qui connectent d'un clic.
- **Sur le Mac, depuis la barre de menus** : `macos/build-app.sh` installe `~/Applications/LightMCP.app`, qui lance le serveur compilé, le relance s'il plante, le recompile, ouvre l'interface et les journaux, et peut s'ouvrir à la connexion (voir [macos/README.md](../macos/README.md)).
- **Sur un PC Windows, depuis la zone de notification** : `windows\build-app.ps1` installe la même app dans `%LOCALAPPDATA%\LightMCP` (voir [windows/README.md](../windows/README.md)).
- MCP : `http://<machine>:8790/mcp` avec le jeton de `npm run light -- token`, ou en stdio avec `node dist/cli/main.js serve --stdio --no-http`. La page **Connexion IA** de l'interface donne la marche à suivre par client.
- **Pendant la transition avec QLC+** : un seul des deux émet. Lancer le serveur en veille (`npm run serve -- --standby`) et suivre [bascule-qlc.md](bascule-qlc.md) ; sur un Mac partagé avec QLC+, mettre `"discovery": false` (port 6454).
- **En ligne de commande** : `npm run light -- check`, `selftest --cadence`, `pack`, `standby on|off`… (`npm run light -- help`). La CLI passe par le serveur s'il tourne, sinon elle ouvre les données directement.

### Port et interface réseau
Dans `data/machine/config.json`, section `server` (à la main, serveur arrêté ou redémarré ensuite) :

```json
{ "server": { "port": 8790, "host": "0.0.0.0", "publicUrl": "https://lumiere.example.com" } }
```

- `port` : 8790 par défaut. L'option `--port` et la variable `PORT` passent avant le fichier.
- `host` : `0.0.0.0` (défaut) écoute sur toutes les interfaces, donc les tablettes du réseau local ; `127.0.0.1` réserve le serveur à la machine, par exemple derrière un reverse proxy installé dessus. `--host` passe avant.
- `publicUrl` : l'adresse publique derrière un reverse proxy (voir le [README](../README.md#accès-depuis-lextérieur-reverse-proxy)) ; avec elle, `trustProxy` (nombre de proxys devant le serveur, `1` en général, ou la liste de leurs adresses, comme `["127.0.0.1"]`). L’adresse du client sert à la limite des PIN et à lier un lien de téléchargement à son lecteur. Un nombre fait confiance au premier intermédiaire, quel qu’il soit : derrière un proxy, ne laisser le port joignable que par lui (`host` à `127.0.0.1`), ou donner la liste des adresses du proxy. Le proxy ne doit pas journaliser les liens `/api/plugins/light/public/download/…` : voir l’exemple nginx du README (le même que sur la page Connexion). Le journal d’erreurs de nginx écrit lui aussi l’adresse complète quand le serveur ne répond pas : l’exemple n’y garde, pour ce chemin, que les erreurs graves (`error_log … crit`, chemin du fichier à adapter) et coupe la mise en tampon, dont l’avertissement de fichier temporaire l’écrirait. Dans une liste `trustProxy`, un réseau a au moins un bit de préfixe (`0.0.0.0/0` est refusé).

### Tablettes et téléphones
- Ouvrir l'adresse du serveur dans le navigateur, puis **« Ajouter à l'écran d'accueil »** (Safari : bouton de partage ; Chrome : menu) : l'interface s'ouvre ensuite comme une application, sur le Live, sans les barres du navigateur (Safari sur iPad ne sait pas mettre une page en plein écran autrement).
- En plein écran (⛶ sur le Live), l'**écran reste allumé** pendant le service, là où le navigateur le permet (adresse HTTPS ou localhost ; pas sur une adresse IP du réseau local en http).
- La session tient d'un redémarrage du serveur à l'autre. Par défaut elle reste dans l'onglet : une application de l'écran d'accueil que le système a fermée redemande le PIN ou le mot de passe. Sur une tablette dédiée à la scène, cocher **« Rester connecté sur cet appareil »** à la connexion (la session survit alors à la fermeture, jusqu'à 12 h sans servir ; « Quitter » l'efface) ; à éviter sur un appareil partagé.

## 3. Reprendre un show QLC+
1. Copier les définitions de fixtures (`.qxf`) dans `data/fixtures/` : celles de la bibliothèque QLC+ du Mac et les tiennes.
2. Dans l'interface : **Import**, choisir le `.qxw`, lire la proposition, puis **Appliquer**.
   - Fixtures, canevas, looks (pas exacts), groupes exclusifs, masters et mappings MIDI sont créés, avec les **mêmes notes**.
3. **Reconstruire** : les looks reconnus deviennent des techniques éditables quand le rendu reste fidèle.
4. **Auto-test** : chaque mapping est rejoué, et l'effet, l'exclusivité et la latence sont vérifiés.
5. Dans **Show**, choisir le **look de secours** du Panic neutre. Sans look de secours, le Panic fait un Blackout.

## 4. MIDI et Ableton
- **Local (IAC)** : page **MIDI**, profil `local` (entrées dont le nom contient « IAC »). Dans Live, sur la sortie du bus IAC, activer Sync pour l'horloge.
- **RTP-MIDI** : enregistrer un profil avec `rtp.enabled` à vrai (par l'API `midi.profile.save`), puis le sélectionner. Sur le Mac : Configuration audio et MIDI → Réseau → Annuaire « + » → IP du serveur, port 5004 → Connecter.
- **Retour LED** : choisir une sortie distincte des entrées. Le serveur refuse une sortie qui boucle sur une entrée.
- **Rack Ableton** : déposer la coquille (un MIDI Effect Rack à une chaîne, exporté de ta version de Live) dans `data/private/shell.adg`, puis lancer `export.ableton.rack`. Le rack est écrit dans `data/exports/`.
- **Live Set** : copier ton `.als` dans `data/private/`, Live fermé, puis lancer `export.liveset` (setlist, nom de piste). La copie est écrite dans `data/exports/`.

## 5. Concevoir avec l'IA (MCP)
Exemples de demandes :
- « décris la scène » (ressource `light://stage`) ;
- « crée un look intimité / adoration sur le canevas mur » (`look.from_intent`) ;
- « remplis la grille du chant X » (`song.grid_fill`) ;
- « vérifie le show » (`show.lint`).

Ta base de connaissances couleur personnelle se dépose dans `data/private/knowledge.json`. Elle complète la base générique, mot par mot.

## 6. Données
Tout est dans `data/`, exclu de git :

| Dossier | Contenu |
|---|---|
| `machine/` | configuration, rôles |
| `venues/` | lieux |
| `shows/` | shows |
| `fixtures/` | définitions de fixtures |
| `imports/` | fichiers à importer |
| `private/` | coquilles Ableton, base de connaissances personnelle |
| `exports/` | fichiers générés |
| `backups/` | versions précédentes |

Chaque objet est un fichier JSON lisible, et les sauvegardes conservent automatiquement la version précédente.
