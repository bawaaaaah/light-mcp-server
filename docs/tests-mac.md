# Essais à faire ensemble sur le Mac de régie

## Checklist des essais restants

Commencer en simulation. Préparer une copie du show et du lieu, relever la version de travail et vérifier la veille avec `npm run light -- call output.status`. Passer à la sortie réelle uniquement pendant un créneau convenu, après accord explicite de l’utilisateur, qui garde la main sur la veille et observe le matériel. Pour chaque ligne, relever la version, le résultat (réussi, échec ou reporté) et l’observation anonymisée. Les procédures plus bas détaillent la préparation et les essais historiques.

### Définition, transitions et sortie

- [ ] **T39 — Un essai temporaire Art-Net unicast.** Dans **Lieu → Bibliothèque → Simulation DMX**, ouvrir la correction privée enregistrée d’un appareil à mode exclusivement lumineux et continu 8 bits (par exemple un gradateur ou une barre LED admissible). Avec QLC+ fermé, vérifier la route active vers **un seul récepteur Art-Net unicast explicitement choisi**, l’adresse univoque, la valeur calculée par le show et l’absence de look, forçage ou fader sur le canal essayé. Simuler d’abord. Choisir ensemble une valeur distincte du rendu courant, compatible avec le banc, puis cliquer sur **Préparer l’essai**. Après vérification de l’adresse, de l’octet et de la durée, l’utilisateur clique sur **Confirmer et envoyer sur Art-Net**. Observer côté récepteur et sur l’appareil la variation d’un seul canal pendant au plus une seconde, puis son retour à la valeur du show. Inscrire séparément l’accusé local d’envoi, la réception et le retour observé. La procédure s’arrête après cet essai. Voir la [spec T39](specs/venue-fixtures-stage.md#fixtures).
- [ ] **T5 — Plages sans fondu et canaux supplantés.** Modes du **MAC MAH MAC WASH 1915Z-R**, numérotation DMX à partir de 1. Les pages 6 à 8 confirment les canaux et indiquent 0–255 pour chaque sélecteur. [Manuel Mac Mah](https://ribalto.com/en/index.php?controller=attachment&id_attachment=15452)

  | Mode | Macro Function | RVBW | Halo Effect | RVB du halo |
  | --- | --- | --- | --- | --- |
  | 21 canaux | 14 | 9–12 | 20 | 17–19 |
  | 29 canaux | 22 | 9–20 (trois groupes) | 28 | 25–27 |

  L’utilisateur observe que **Macro Function** prend la main sur le RVBW et **Halo Effect** sur le RVB du halo. Il confirme l’octet **0 au repos pour les deux sélecteurs**, dans les deux modes. Les valeurs actives qui supplantent réellement la couleur et le délai de reprise du contrôle manuel au retour à 0 restent à relever ensemble sur l’appareil. Une fois les bornes confirmées, déclarer ces plages dans la copie du lieu pour le mode concerné et activer les pistes. Avec deux looks et un fondu lent, vérifier le saut à mi-fondu d’un enchaîné qui touche une plage protégée, l’absence de programme intermédiaire et l’interpolation d’un trajet entièrement continu. Comparer les deux sens et une relance en cours de fondu. Vérifier dans la console DMX l’explication de la prise de main et observer quand les canaux de couleur reprennent la main. [Spec moteur](specs/engine-effects-timing.md#fondu-des-canaux-bruts-dun-look-t3-2026-11-08)

> **Cas synthétique à plusieurs zones de repos.** Pour un sélecteur fictif au repos sur 0–10, 120–130 et 245–254, déclarer séparément les plages actives 11–119, 131–244 et l’octet 255, si elles ont toutes la même dépendance. La simulation des 256 valeurs confirme qu’une seule plage active correspond hors repos et que les trois zones de repos restent libres. Sur un appareil identifié plus tard, relever les plages dès la première vérification de sa définition.

- [ ] **T20b, T22, T56 — Bibliothèque et contrôle du patch.** Sur une copie, retrouver la définition réellement utilisée, comparer les canaux des modes avant le patch, ouvrir et modifier une copie privée puis comparer ou restaurer sa version. Pour un changement de mode, comparer le plan aux adresses et aux liaisons attendues. Lire le mode sur l’appareil et l’attester depuis le patch. Le diagnostic doit distinguer appareil vérifié, appareil restant à vérifier et chevauchement éventuel.
- [ ] **Définitions couleur et profil Chauvet.** Dans la Bibliothèque ou le Patch, ouvrir **Modifier la définition**, vérifier le mode effectif et comparer les têtes RGBW du Wash 1915Z-R en 21 et 29 canaux. Comparer la roue du Spot 200 à ses couleurs réelles. Importer le [QXF Chauvet](fixtures/README.md) sur la copie du lieu et vérifier le rouge, le vert, le bleu et le blanc en 15CH, puis les zones des modes utilisés. Relever le comportement du contrôle de température à 235 si ce canal est utilisé.
- [ ] **T19 et T36 — Gobos et fonctions hors couleur.** Sur un appareil qui dispose d’une roue de gobos, choisir quelques plages documentées dans les pas d’un look. Vérifier le motif réel et, si une image lui est associée, le comparer à l’aperçu 2D ou 3D. Sur le banc adapté, vérifier aussi les fonctions optiques utilisées en régie (par exemple prisme, zoom et focus) et leur retour à la valeur attendue entre deux pas.
- [ ] **T18, T21 et reset T11 — Roue, têtes et commande volontaire.** Sur le spot à roue, vérifier les cases et observer violet → magenta. Chronométrer la fenêtre au noir (`changeMs`, valeur par défaut 300 ms) et noter le résultat. Sur le wash, adresser séparément les trois zones dans le mode 29 canaux et comparer faisceaux et aperçu. Sur un appareil de test adapté, convenir des origines autorisées du reset (interface, CLI, MCP), de l’octet dans la plage Reset et de la durée (5 s à valider), exécuter uniquement un reset convenu et observer durée et retour à l’état utile.
- [ ] **T2, T3, T4 et T35 — Rejouer les défauts d’enchaînement sur le show.** Enchaîner A → B → A avant la fin du fondu. A repart de son niveau et de sa phase courants sans flash. Refaire le fondu de 3 s sur les appareils du groupe initial si différents du spot et de la barre déjà contrôlés. Avec le lissage actif, cliquer à mi-course puis aux extrémités du DCA et vérifier le niveau demandé. Sur la copie du show en veille ou sortie locale, lancer une scène brute de lampe sous DCA et grand master sous 100 %. Contrôler le dosage unique du DCA, la course du grand master et le halo du groupe dans la console DMX.
- [ ] **T38 — Défaut réseau réel.** Sur une route de banc isolée, provoquer une cible devenue injoignable ou une cible choisie qui ne correspond plus à celle vue pour cette adresse Art-Net. Vérifier le diagnostic dans **Réglages** et `output.status` après le délai de grâce, puis remettre la route initiale.

### Lyres et couleurs

- [ ] **T8, T23, T30 — Calibrer et vérifier sur la scène.** Sur une lyre, vérifier les corrections manuelles, inversions et butées au pad puis en visée. Sur plusieurs lyres, enregistrer des visées vers plusieurs repères communs espacés, avec de la variation en hauteur. Examiner les erreurs et l’incertitude avant d’appliquer la triangulation, puis viser un repère réservé pour contrôler le résultat. Refaire avec des positions placées à l’œil et une largeur de référence. Vérifier l’aperçu, la marge et l’annulation du redimensionnement.
- [ ] **T24, T25, T26 — Cibles, mouvements et verrous.** Engager une cible 3D sur un groupe, la déplacer en XY et Z puis reprendre une lyre au pad. Observer la glisse entre look, cible et main et le retour via **Rendre la main**. Le verrou souple laisse le pad agir et bloque look et cible. Le verrou dur bloque aussi le pad et le dégel glisse. Vérifier qu’une lyre hors de portée est signalée et tenue, et que le Panic désengage la cible.
- [ ] **T27, T28 — Visée et parcours de zones.** Choisir une zone au plan puis au pad, vérifier le point exact via **Point exact** et contrôler que la visée reste bornée. Lancer un parcours à trois zones en boucle puis en aléatoire après un essai en sortie locale. Comparer les faisceaux à l’aperçu Live, y compris l’indication d’une zone inaccessible.
- [ ] **T13 — Canevas et repérage.** Ajouter les trois zones et le halo du Wash 1915Z-R en mode 29 sur un canevas de la copie du show. Déplacer le halo et vérifier que le nom de la tête et ses adresses restent les mêmes. Pendant le créneau convenu, cliquer **Repérer sur scène** pour un appareil compatible et observer la lumière fixe puis le retour au rendu en cours. Insérer une cellule au milieu d’un pas peint et comparer l’aperçu avec l’option de continuité décochée puis cochée.
- [ ] **T28 — Pad et pas synchronisés.** Régler un arrêt X/Y commun puis des positions individuelles. Rejouer un look en boucle, en aller-retour puis en ordre aléatoire pondéré, avec mouvement et canaux bruts synchronisés. Comparer le numéro du pas couleur aux mouvements et aux octets bruts lorsque l’ordre saute un pas.
- [ ] **Pad X/Y sur iPhone — la page ne défile pas pendant un glissé.** Sur un vrai iPhone (Safari), sortie en veille ou simulée, ouvrir le Live sur une page assez longue pour défiler. Poser le doigt dans un pad X/Y, glisser jusqu’à sortir largement du pad en bas puis en haut : la page ne défile pas, aucun rebond, le pad suit le doigt et reste à son bord. Relâcher, puis faire défiler la page au doigt hors du pad : elle défile. Refaire dans le panneau d’une lyre (page Lieu). Voir [tableaux de bord](specs/ui-dashboards.md), « Pad XY pan/tilt ».
- [ ] **T29, T32 — Mouvements indépendants, sous-looks et positions nommées.** Rappeler une position depuis le panneau et depuis un look, modifier la position puis vérifier que le look suit et que **Rendre la main** restitue la couche suivante. Lancer deux parents avec un sous-look partagé aux réglages différents. Vérifier le temps et le mouvement indépendants, la collision indiquée et les réglages du dernier parent lancé.
- [ ] **T41, T42 — Couleurs et blanc automatique.** Appliquer un favori en direct à un appareil et à un groupe, vérifier que le niveau suit le DCA puis rendre la couleur du look. Sur une roue, vérifier la case la plus proche. Comparer le même look sur un appareil RVBW avec et sans **Blanc automatique**, sur blanc, pastel et blanc explicite. Comparer la sortie de chaque tête à la console DMX et vérifier que la couleur manuelle conserve son réglage propre.

### Contrôleurs et logiciels de régie

- [ ] **T9 — Apprentissage et retour MIDI Pan/Tilt.** Avec le contrôleur réel et la sortie simulée, apprendre un CC par axe depuis la fiche de la lyre. Vérifier que la première valeur 0 est prise en compte, que chaque CC conserve la position de l’autre axe et que deux ports de noms proches restent distincts. Sur une sortie MIDI dédiée, activer **Position envoyée (CC)**, déplacer la lyre depuis l’interface et vérifier que le retour suit les octets de la console DMX, y compris quand le verrou dur bloque une consigne. Débrancher et rebrancher la sortie puis vérifier que le contrôleur retrouve la position courante. Pour un encodeur relatif, choisir la convention du contrôleur, vérifier un cran dans chaque sens et une rotation rapide, puis confirmer que la première rotation repart de la position visible et respecte les butées.
- [ ] **T10 — Première tranche manette, après disponibilité sur la version testée.** Commencer avec la manette réelle et la sortie simulée. Sur deux lyres, vérifier que la manette attend un armement explicite, que chaque stick déplace sa lyre à partir de sa position courante et reste neutre au repos, que chaque gâchette ouvre le faisceau de sa lyre et que le bouton d’épaule change la sélection. Si les deux définitions annoncent des polarités de zoom opposées, comparer les octets, qui doivent évoluer en sens opposés. Vérifier que le désarmement et le débranchement arrêtent le pilotage. Refaire avec les deux lyres observées pendant le créneau convenu. Dans ce même navigateur, enregistrer une scène avec deux lyres, un bouton de façade affecté à un look et une gâchette affectée à un fader de canal. Changer de scène et vérifier le désarmement, le retour au neutre avant la reprise et la persistance après rechargement. Le pavé tactile et le gyroscope relèvent de tranches ultérieures.
- [ ] **Web MIDI Admin, après disponibilité sur la version testée.** Avec le rôle Admin et un contrôleur USB réel, observer autorisation du navigateur, liste des ports et événements au moniteur. Actionner un contrôle mappé dans le show de test, vérifier le retour MIDI lorsqu’il est configuré et débrancher pendant une action tenue. Dans **Réglages → Relais Web MIDI**, relever les réglages actuels, modifier la fenêtre de regroupement sur l’instance de test et vérifier qu’un navigateur déjà ouvert applique la nouvelle politique. Vérifier l’accès aux réglages depuis un compte autorisé et leur masquage pour un compte sans ce droit. Rétablir le réglage de départ, puis contrôler le comportement de perte et de reconnexion prévu par le profil. Vérifier aussi le hot-plug MIDI local P1 et la latence RTP-MIDI système si cette mesure manque encore. Voir les procédures [P1](#1-p1--midi-local-depuis-node-agent--utilisateur) et [P7](#3-p7--rtp-midi-intégré-au-serveur-agent--utilisateur).
- [ ] **Ableton Live et show réel.** Avec Live fermé pendant toute écriture du Live Set, faire ouvrir la copie exportée et contrôler stabilité, repères, clips et tempos ([P8](#4-p3-et-p8--rack-et-live-set-agent-prépare-utilisateur-ouvre-dans-live)). Sur la copie du show réimporté, lancer la setlist et vérifier le suivi des sections, la reprise au milieu, les programmes de règles et, s’ils servent en régie, AbleSet et Link ([§ 6](#6-reprise-du-show-réel-et-auto-test-agent-puis-utilisateur-pour-regarder-la-lumière), § 6 bis à 6 quater).
- [ ] **QLC+, Art-Net et sACN ordinaires.** Sur la copie du workspace, vérifier que les retouches sont préservées à la réimportation. Observer la sortie réelle sur les ports Art-Net puis sACN. Pendant la répétition, suivre la [bascule QLC+ dans les deux sens](bascule-qlc.md), relever le partage du port, la fusion et son délai de maintien, puis confirmer si la bascule se fait sans noir ni saut pendant la lecture. Suivre [§ 6 quater](#6-quater-essais-des-ajouts-du-2026-10-21-et-22-agent-prépare-utilisateur-regarde) pour les faders, sélecteurs et machines, le tempo, OS2L, le RTP-MIDI réseau et l’interface tablette selon le matériel et les usages de régie.
- [ ] **T1 — DMX USB, seulement si l’utilisateur reprend cette sortie.** En Art-Net, laisser l’essai en attente. Si retour à l’Open DMX FTDI, lancer sur un univers libre un essai d’une heure autour de 30 trames/s et noter scintillement éventuel, cadence, écart maximal et erreurs. Vérifier la reprise au rebranchement selon [§ 6 quater](#6-quater-essais-des-ajouts-du-2026-10-21-et-22-agent-prépare-utilisateur-regarde).

## Règles à respecter
- Lire d'abord [`HANDOFF.md`](HANDOFF.md) et [`../CLAUDE.md`](../CLAUDE.md).
- **Confidentialité** : ne jamais recopier dans le dépôt (doc, code, tests, commits) de nom de lieu, d'événement, de chant ou de personne, ni d'IP réelle. Les fichiers de l'utilisateur vont dans `data/` (exclu de git). Écrire des résultats **anonymisés** (« bus IAC », « node 1 », « 8 sections »…). Faire un grep de contrôle avant chaque commit.
- **Ne jamais écraser un fichier de l'utilisateur** : travailler sur des copies (`data/private/`, `data/imports/`), en particulier pour les `.als` et `.qxw`.
- **Live fermé** pendant toute écriture de `.als` ; **QLC+ fermé** pendant les tests Art-Net (port 6454).
- Ce qui demande une action humaine (brancher un contrôleur, cliquer dans Live, regarder la lumière) : **le demander à l'utilisateur, une étape à la fois**, et attendre sa réponse.
- Répondre à l'utilisateur en français.

## 0. Préparation (agent seul)
```bash
node -v                       # ≥ 22.6
npm install
npm install-scripts approve esbuild @julusian/midi && npm rebuild esbuild @julusian/midi   # si npm ≥ 12
npm run build
npm test                      # doit être tout vert
npx playwright install chromium firefox && npm run test:ui   # tests de l'interface dans un navigateur (Firefox pour quelques specs)
```
Le serveur des tests UI est jetable et réservé à la suite (décision du 2026-12-01) : il démarre sur un espace de données vide à chaque lancement, avec un seul exécutant, sans second client ni données autres que celles créées par les tests ou leur préparation.

Noter les versions (macOS, Node, Ableton Live) dans le rapport.

## 1. P1 — MIDI local depuis Node (agent + utilisateur)
1. `npm run proto:midi -- --list` → noter le nom exact du **bus IAC** et des contrôleurs USB.
   - Si le module MIDI ne se charge pas : noter l'erreur exacte (architecture arm64/x64, prébuild), c'est un bloquant à corriger.
2. **Latence** : `npm run proto:midi -- --latency --out "IAC" --in "IAC" --count 500` (le bus IAC renvoie ce qu'il reçoit). Critère : p95 < 2 ms.
3. **Hot-plug** : `npm run proto:midi -- --watch` puis **demander à l'utilisateur** de débrancher/rebrancher un contrôleur USB. Critère : apparition/disparition signalée en ≤ 1 s.
4. **RTP-MIDI système** : demander à l'utilisateur de créer une session dans *Configuration audio et MIDI → Réseau*, puis refaire `--list` et la mesure de latence à travers elle.

## 2. P4 et P5 — horloge, position et aftertouch depuis Ableton (utilisateur dans Live)
Préalable (utilisateur) : Live → Préférences → Link · Tempo · MIDI → sur la sortie du bus IAC, **Sync** et **Track** activés.
1. Lancer `npm run proto:midi -- --in "IAC"`.
2. Demander à l'utilisateur de **lancer la lecture** : vérifier le BPM affiché (±0,5 du tempo de Live) et que la position avance.
3. Demander un **changement de tempo** : le BPM suit en moins d'un temps.
4. Demander un **saut dans l'arrangement** (clic plus loin, puis lecture) : la position affichée (mesure.temps) doit correspondre à celle de Live (SPP).
5. Demander **Stop** : « horloge : absente » ou arrêt, puis **Sync désactivé** : l'alerte « horloge absente » doit apparaître. Avec le serveur lancé et un look en temps qui joue : **le look doit continuer au dernier tempo** après Stop (il ne se fige pas), et reprendre au tempo de Live à la relecture, y compris après un saut en arrière dans l'arrangement. Noter si Live envoie l'horloge quand il est arrêté.
6. **P5** : demander de jouer un clip contenant de l'**aftertouch** (enveloppe de pression) : des lignes `polyAT`/`chanAT` doivent apparaître entre note on et note off. Si Live n'en émet pas, le noter (le mode Momentané fonctionne alors sans « suivre l'aftertouch »).

Astuce : si AbleSet est installé, `/midi/send/...` en OSC (port 39051) permet d'injecter des notes sans clip ; l'utilisateur a déjà un client de ce type dans son espace de travail privé.

## 3. P7 — RTP-MIDI intégré au serveur (agent + utilisateur)
1. `npm run proto:rtp -- --bench` → noter p50/p99.
2. `npm run proto:rtp -- --listen --port 5004` puis demander à l'utilisateur : *Configuration audio et MIDI → Fenêtre → Configuration du réseau MIDI → Annuaire « + » → 127.0.0.1 port 5004 → Connecter*, et de router une piste MIDI de Live vers cette session.
3. Critères : « session connectée » affichée, notes reçues, horloge suivie si Sync est activé sur cette destination.

## 4. P3 et P8 — rack et Live Set (agent prépare, utilisateur ouvre dans Live)
1. Demander à l'utilisateur d'exporter depuis Live **un MIDI Effect Rack à une seule chaîne** (la « coquille ») et de le copier dans `data/private/shell.adg` (ou utiliser celui de son espace de travail privé).
2. `npm run proto:adg -- --shell data/private/shell.adg` → `prototypes/out/test-rack.adg`.
3. Demander à l'utilisateur de le glisser sur une piste MIDI : vérifier **ouverture sans erreur, 6 chaînes nommées, key zones d'une seule touche (éditeur de zones), couleurs, et qu'une note de clip allume la bonne chaîne**.
4. Copier un Live Set de travail (jamais l'original) dans `data/private/test.als`, Live **fermé**, puis :
   `npm run proto:liveset -- --als data/private/test.als --track "<nom exact d'une piste MIDI qui a déjà un clip>"`.
5. Demander à l'utilisateur d'ouvrir `prototypes/out/test-set.als` : **pas de plantage** (y compris 1 minute après l'ouverture), repères Chant A/B/C + STOP, 9 clips nommés avec leur note, paliers de tempo 72/128/96.
6. Si Live plante : récupérer le rapport (`~/Library/Logs/DiagnosticReports/Live-*.ips` et `~/Library/Application Support/Ableton/Live Reports/`), comparer avec les causes connues (clips « fenêtrés », `TakeId` dupliqués : voir `research/retour-experience-utilisateur.md`).

## 5. P6 — découverte Art-Net (sur le réseau lumière, QLC+ fermé)
1. `npm run proto:artnet -- --seconds 5` (éventuellement `--interface en0`).
2. Critères : chaque node répond (IP, nom, sorties/port-addresses). Noter les résultats **anonymisés**.
3. Puis `npm run serve` et page **Réglages** : les nodes apparaissent, la sortie compte des paquets.

## 5 bis. Bascule avec QLC+ (agent + utilisateur, sur le réseau lumière)
Suivre [`bascule-qlc.md`](bascule-qlc.md) en répétition, et noter :
1. **Partage du port 6454** sur le même Mac : lancer QLC+ (sortie Art-Net active), puis le serveur avec la découverte **active**. QLC+ envoie-t-il toujours ? La page Réglages indique-t-elle « découverte unavailable » ? Puis dans l'ordre inverse (serveur d'abord, puis QLC+) : QLC+ arrive-t-il à ouvrir sa sortie Art-Net ? Si un ordre pose problème, garder `"discovery": false` sur ce Mac (recommandation actuelle) et le noter.
2. **Comportement du node** quand les deux envoient : fusion HTP ou LTP, durée de maintien d'une source muette (couper QLC+ et chronométrer), bit de fusion vu dans Réglages (si découverte active).
3. **Bascule complète** dans les deux sens pendant qu'Ableton joue : pas de noir, pas de saut ; temps total.
Résultats anonymisés dans `research/proto-resultats.md` (section P6).

## 6. Reprise du show réel et auto-test (agent, puis utilisateur pour regarder la lumière)
1. Copier les définitions de fixtures de l'utilisateur dans `data/fixtures/` :
   `cp ~/Library/Application\ Support/QLC+/Fixtures/*.qxf data/fixtures/` (et celles de la bibliothèque QLC+ si besoin).
2. Copier son workspace dans `data/imports/` (copie !).
3. Définir les PIN : `npm run light -- pin regisseur <pin>` et `npm run light -- pin admin <pin>`.
4. `npm run serve`, ouvrir `http://localhost:8790`, page **Import** : proposition → vérifier les avertissements (définitions manquantes = 0 attendu) → **Appliquer** → **Reconstruire** (proposition) → **Auto-test**.
   Critères : auto-test 100 % des mappings, exclusivité OK, latence max < 10 ms. Puis l'auto-test avec **« Mesurer aussi la cadence »** : toutes les lignes ✔ (comparer avec la mesure de cadence de son propre banc de test).
5. Avec le node Art-Net et le vrai kit (QLC+ fermé), demander à l'utilisateur de **regarder** : chaque section lancée depuis la page Live correspond-elle visuellement à QLC+ ? Le Panic, le Blackout, les masters ?
6. **Plantage simulé** : un look qui joue, arrêter le serveur (Ctrl-C) et le relancer aussitôt : la lumière revient telle quelle en quelques secondes (message « Reprise après redémarrage » dans le terminal).
7. **Avec Ableton** (profil MIDI « local », bus IAC) : demander à l'utilisateur de jouer sa setlist ; les sections doivent suivre les clips, et la reprise au milieu d'une section (scrub) doit rallumer la bonne section quand « Suivre la position MIDI » est actif.

## 6 bis. Réimporter le vrai show (après les mises à jour du 2026-10-15)
Les faders QLC+ hors gradateur (blanc, UV, strobe, machines) deviennent maintenant des **faders de canaux**, et les Submasters des DCA. Réimporter le workspace **sans `--replace`** : `npm run light -- import qxw data/imports/<copie>.qxw` (proposition), puis `--apply`.
- Le rapport « Fusion avec le show existant » doit montrer des faders de canaux **ajoutés**, les looks **identiques** (ou mis à jour si le workspace a changé), et rien de retouché à la main écrasé (liste « conservés »).
- Les looks importés avant ce suivi et différents apparaissent « à vérifier » : ils sont conservés.
- Relancer l'auto-test (avec la cadence) : 100 % attendu ; vérifier dans la page Show que les faders de canaux listent les bons canaux.
- Définitions : copier dans `data/fixtures/` les `.qxf` du dossier personnel de QLC+ (`~/QLC+/Fixtures` sur l'ordinateur de l'utilisateur, ou l'équivalent sur le Mac) **et** ceux fournis avec QLC+ (`/Applications/QLC+.app/Contents/Resources/Fixtures/`, sous-dossiers par fabricant) pour les modèles qui manquent encore. Le gradateur « Generic » est connu sans `.qxf`. Un mode de nom différent mais de même nombre de canaux est retenu (signalé). Attendu : **aucune** « définition manquante » (vérifié sur les workspaces de l'utilisateur avec ces deux sources).
- Les séquences sans couleur (fumée, hazer) deviennent des looks « machines » à canaux bruts, lancés par les mêmes notes : vérifier avec l'utilisateur qu'une note de fumée envoie bien la fumée.
- Page Show, « + Nouveau fader de canaux » : créer un fader sur le canal strobe (ou UV) de plusieurs projecteurs ; le mapper sur un CC (page MIDI) et vérifier avec l'utilisateur qu'il règle tous ces projecteurs ensemble.

## 6 ter. Programmes de règles depuis Ableton
1. Copier un clip MIDI de Live (par exemple le clip « A #100 » de la piste « Show TAG ») dans `data/private/shell.alc` (copie !).
2. Créer un programme « Prière » avec Program Change #100 et une règle « max 40 % » attachée (page Lieu, « Règles et limites »), puis `npm run light -- export programs`.
3. Demander à l'utilisateur de glisser `data/exports/programmes/priere-100.alc` dans Live (Live fermé n'est pas nécessaire pour un clip) : **le clip s'ouvre sans erreur** ? Le lancer : le programme « Prière » devient actif dans l'en-tête de l'interface.
4. `npm run light -- export mid --song <id>` puis glisser le `.mid` sur une piste MIDI : les notes des looks sont-elles là au bon endroit ? **Les Program Change sont-ils conservés par Live** (à noter : on pense que non) ?
5. Si non : page MIDI, nouveau mapping sur une note, action « Activer un programme de règles » ; une note dans un clip Live active alors le programme.
6. Une section sans programme **garde** le programme actif (choix de l'utilisateur) : le vérifier en lançant la section qui suit « Prière ».

## 6 quater. Essais des ajouts du 2026-10-21 et 22 (agent prépare, utilisateur regarde)
Avant chaque essai qui allume : `npm run light -- call output.status` (veille ?) et prévenir l'utilisateur. Rien ici ne demande de fermer QLC+ ou Live, sauf mention.

1. **Sortie vers le node** : Réglages → Sortie DMX. Aucune ligne « aucun node vu ne sort cette adresse » ; le port Art-Net du node montre « DMX en sortie ». Lancer un look **sans machine** et demander à l'utilisateur si les projecteurs branchés sur ce port s'allument comme prévu. Pour le port sACN : régler un univers en sACN (même page) et vérifier de même. Résultats anonymisés (« node 1, port 2 »).
2. **Machines et sélecteurs** : avec la machine à bulles/brume branchée, lancer un look qui colore ses LED : **ni bulles, ni fumée, ni ventilation** ne doivent partir (Console DMX, « pourquoi ce canal » : attribut « effet »). Le canal « Mode Selection » des barres LED reste à 0.
3. **Faders et DCA** : créer un fader « Bords » (Dimmer des barres extrêmes, arbre de la page Show), un fader « Centre » (Dimmer + rouge des barres centrales) et un DCA qui les dose ; les poser sur le Live et faire regarder : à 0 les barres s'éteignent, le DCA dose les deux.
4. **Tempo** : (a) widget Tap, taper un BPM : les looks suivent ; « ↺ MIDI » apparaît quand Live joue, un appui rend la main à Live. (b) 🎤 : sur une musique jouée dans la salle, le bouton passe en « suivi » en une dizaine de secondes, BPM juste à 1 près. (c) **Horloge en sortie** : seulement avec l'accord de l'utilisateur, une piste de Live réglée pour suivre une horloge externe sur un port qui n'est **pas** une entrée surveillée ; Live prend le tempo de la lumière.
5. **DJ (OS2L)** : VirtualDJ sur un ordinateur du réseau (ou celui-ci) ; dans ses réglages OS2L, la régie « Lumière » apparaît d'elle-même (sinon `os2lDirectIp` = adresse de Réglages → DJ (OS2L)). Le tempo de la régie suit le morceau (Live arrêté) ; un bouton du pad nommé comme un look le lance ; un curseur mappé (page MIDI, Source : DJ) règle un DCA.
6. **AbleSet** : lancer AbleSet ; page MIDI → « Suivre AbleSet » : chant et section s'affichent. Un chant du show au **même titre** qu'un chant de la setlist, ses sections aux **mêmes noms** : en lecture, chaque section lance la sienne (pas en doublon avec des notes MIDI qui lancent les mêmes sections : les désactiver pour l'essai). Page Chants, « ⇥ AbleSet » envoie AbleSet sur le chant.
6 bis. **Ableton Link** : Live ouvert, Link activé dans ses préférences ; page MIDI, « Le tempo suit » → Ableton Link : « 1 pair(s) entendu(s) » et le BPM de Live ; changer le tempo dans Live, la lumière le suit. Dans la seconde, « temps alignés » s'ajoute (`link.status` : `phase: true`) ; lancer un look au temps (flash) et le métronome de Live : les deux tombent ensemble, à l'oreille et à l'œil (la mesure, le « 1 », peut être décalée : attendu). Si aucun pair n'est vu, ou jamais « temps alignés », le noter : le format des annonces ou des mesures serait à revoir (`src/plugins/light/link/link.ts`).
6 ter. **DMX USB** : seulement avec l'accord de l'utilisateur, QLC+ sans sortie USB ouverte ; brancher l'interface USB (celle du workspace QLC+, puce FTDI) et des projecteurs sur sa ligne. Réglages → Routes → « ↻ Chercher les interfaces » : elle apparaît (`/dev/cu.usbserial-…`). Un univers **libre** (pas celui des nodes) → cocher DMX USB, type **Open DMX** (FT232R) ; « Interfaces DMX USB » : « envoie » et un compteur qui monte (≈ 30 par seconde). Lancer un look : les projecteurs de la ligne USB suivent, **sans scintillement**. En cas de flash : relever `output.status` → `usb.devices[]` deux fois à quelques secondes d'écart (débit ≈ 30 trames/s) avec `reopens`, `lastError`, `maxGapMs` et `drainMs` (≪ 22 ms : `drain()` ne tient pas sa promesse, la garde d'émission joue) ; `midi.status` → `node.loopDelay` (charge du processus) ; **lister les routes USB d'abord** (un port nommé par deux routes) ; essayer le même look en Art-Net (s'il flashe aussi, le défaut est dans le moteur, pas dans le USB). Débrancher : l'erreur s'affiche ; rebrancher : « envoie » revient seul. Si rien ne sort en Open DMX, essayer **USB Pro** (et l'inverse) et noter lequel marche. Mettre en veille : QLC+ peut rouvrir l'interface.
6 quinquies. **RTP-MIDI** : page MIDI, « RTP-MIDI sur le réseau » : la session de la régie annonce son port (5006 si le Mac tient 5004). Sur un iPad ou un autre Mac du réseau, une session réseau ouverte : elle apparaît dans la liste ; « Connecter » : le point passe au vert, ses notes s'affichent au Moniteur (« RTP · nom »). Cocher « toujours », redémarrer le serveur : elle est rejointe d'elle-même. Dans Configuration audio et MIDI du Mac, fenêtre Réseau : « light-mcp-server » apparaît dans l'annuaire.
7. **Interface** : sur la tablette, mode édition d'un dashboard chargé : la bande hachurée à droite fait défiler ; un menu du clic droit (appui long) tient dans l'écran ; après un déploiement, le bandeau « nouvelle version » propose de recharger.
8. Noter ce qui marche et ce qui ne marche pas, anonymisé, dans `docs/research/proto-resultats.md`.

## 7. Rapport
- Compléter `docs/research/proto-resultats.md` (tableau de synthèse + une section par prototype, résultats anonymisés).
- Mettre à jour `docs/HANDOFF.md` (« Où on en est ») et `docs/roadmap.md` (avancement).
- Corriger les problèmes trouvés (avec tests), commiter avec un message clair, et faire un résumé en français à l'utilisateur : ce qui marche, ce qui ne marche pas, ce qui reste à décider.
