# HANDOFF — reprendre le projet

Point d'entrée pour un agent ou un humain qui reprend le projet. **À lire en premier.**

## Reprise du chantier lyres (2026-11-21)

- La branche locale `fix/t2-look-restart-mid-fade` porte la reprise. La [liste de travail](todo.md) détaille les lots. La [checklist des essais en régie](tests-mac.md#checklist-des-essais-restants) rassemble les validations à faire ensemble.
- T50 permet d’exporter et d’importer l’installation au format `.lightinstall`. T56 prévisualise les canaux des modes multicanaux avant d’ajouter un appareil à la scène. T22 permet d’attester le mode lu sur l’appareil depuis **Lieu → Patch** et rappelle les vérifications en attente dans le diagnostic du show. Le menu du projecteur propose un Reset confirmé. Les corrections du lieu peuvent déclarer qu’une plage de programme prend la main sur certains canaux, et la console DMX explique cette dépendance à partir de la dernière valeur calculée.
- T5 protège des plages DMX déclarées contre l’interpolation d’un fondu sur les pistes activées. T36 rend les réglages d’optique, de programmes et de machines repérables dans les looks et garde la grille des pas accessible au clavier et au toucher.
- Le panneau **Réglages → Relais Web MIDI** permet d’ajuster la fenêtre de regroupement, le débit et la réserve par connexion ainsi que le comportement si le serveur refuse l’accès. Valeurs par défaut : 15 ms, 400 lots/s, 800 lots et arrêt sur 403.
- **Lieu → fiche de lyre** permet d’apprendre un CC MIDI par axe Pan/Tilt (T9), en absolu ou avec une des trois conventions d’encodeurs relatifs. Le retour **Position envoyée (CC)** lit la position rendue en DMX. L’essai avec un contrôleur reste à faire.
- **Live → Manette** propose le pilotage et les scènes de manette (T10). Une manette standard, activée explicitement, peut piloter deux lyres et leurs zooms. Les scènes nommées permettent d’affecter les lyres, les boutons de façade à des looks et les gâchettes à des faders de canaux. L’essai en régie reste à faire.
- **Show → modifier un look** affiche l’ajout de sous-looks en haut. **Mouvement (lyres) → Pad X/Y** permet de saisir une position commune ou par lyre et de créer un parcours. Un look en **pas exacts** peut synchroniser le parcours et les canaux bruts avec les pas de couleur.
- **Looks partiels** (2026-11-30) : sous « + Nouveau look », le menu ▾ propose « Gobo / optique seul », « Gradateur seul » et « Déplacement seul » (technique `aucune`, canaux bruts sur plusieurs projecteurs ou un groupe, en % ou par le nom de la case ; déplacement depuis le centre ou la position actuelle des lyres). Un canal de machine prend la valeur du **dernier look lancé** ; un look d'optique ou de mouvement seul sans gradateur ni couleur n'éclaire pas, et un look partiel ne relâche personne (sauf groupe exclusif, signalé). Voir [moteur](specs/engine-effects-timing.md), « Looks partiels ».
- **Bibliothèque** et **Lieu → Patch** proposent **Modifier la définition**. L’éditeur s’ouvre sans copie. À l’enregistrement d’une définition partagée, « Modifier pour tous » écrit le fichier en place après un aperçu des lieux et des shows touchés. « Copie pour ce lieu » crée la copie privée de même nom à la confirmation (décision amendée le 2026-12-01). L’historique d’une définition partagée est commun à tous les lieux ; un compte en lecture seule peut consulter l’éditeur. Le [profil Chauvet Freedom Flex Stick](fixtures/README.md) est disponible à l’import.
- **Lieu → Canevas → Éditer** permet d’ajouter une zone ou le halo seul. Chaque cellule affiche sa cible et ses adresses DMX. **Repérer sur scène** déclenche un allumage fixe bref sur un appareil compatible. Lors de l’adaptation des pas, la continuité des couleurs est proposée en option pour les cellules encadrées par deux couleurs.
- **Import → « Remplacer »** (2026-12-02) passe par l’enregistrement de l’éditeur de définitions : aperçu, choix « Modifier pour tous » / « Copie pour ce lieu », report des réglages par lieu, version dans l’historique commun et jeton ; une définition que rien n’utilise est remplacée directement. L’aperçu des gobos suit la règle de plage de la fonction active.
- L’éditeur de définition T39 réunit les corrections du lieu, la simulation DMX, l’historique de migration et l’essai temporaire Art-Net unicast avec confirmation. L’accusé porte sur la remise locale du datagramme. La réception et le retour sur le projecteur attendent un essai en régie. Les images de roue et de gobo T19 acceptent les formats PNG et SVG statiques.

## Où on en est (2026-10-22)
- **v0 fonctionnellement complète côté logiciel**, en attente des tests matériel de l'utilisateur (fin de semaine).
- **Prototypes** : [research/proto-resultats.md](research/proto-resultats.md). **Tests sur le Mac (2026-10-14)** : P1 (bus IAC), P2, P3 (rack chargé dans Live), P4/P5 (horloge, SPP, aftertouch depuis Live), P7, P9 à P11 validés ; **vrai show importé et auto-testé : 92/92 mappings, cadence 100 %**. Restent : P8 (Live Set dans Live), la bascule QLC+ et la sortie vers le node regardée sur scène (P6, découverte sur le réseau lumière, validé le 2026-10-21 : un node à deux ports, l'un en Art-Net, l'autre en sACN), hotplug USB, regard sur la vraie scène ; **réimporter le workspace** sur le Mac (la réimportation garde les retouches faites à la main, voir [tests-mac](tests-mac.md) § 6 bis) : depuis le 2026-10-15 l'import convertit aussi les Scenes et matrices RGB lancées par un widget, les faders Playback, les Submasters au milieu de faders, les séquences de machines (canaux bruts), le gradateur « Generic » ; copier d'abord dans `data/fixtures/` les `.qxf` du dossier QLC+ de l'utilisateur et ceux fournis avec QLC+. **Vérifié hors Mac sur les 16 workspaces de l'utilisateur** : aucune définition manquante, plus aucune fonction lancée par un widget laissée de côté (hors fonctions vides ou supprimées) ; sur deux d'entre eux, tous les looks allument, lint sans erreur, auto-test 100 %.
- **Serveur** (`npm test` : 598 tests verts ; `npm run test:ui` : 146), avancement détaillé dans [roadmap.md](roadmap.md) :
  - registre de commandes unique → outils MCP, routes HTTP, adresses OSC ;
  - sortie Art-Net/sACN + découverte ;
  - lieu (patch, canevas, scène, zones protégées), show (palettes, looks, techniques dont ondes, groupes façon DCA), règles ;
  - lyres : pan/tilt 16 bits, Move FX dans les looks, position manuelle et « viser une zone », roue de couleurs, Blackout qui garde la position ;
  - MIDI (local, RTP, Web MIDI ; modes ; retour ; registre de notes), tempo, OSC, chants/setlist/suivi SPP ;
  - import QLC+ + reconstruction + auto-test (mappings, exclusivité, latence, **cadence mesurée en temps réel**) ; exports (rack, Live Set, conduite) ; conception assistée ; notes ; archives `.lightshow` ;
  - **bascule avec QLC+** : sortie en veille (`light serve --standby`), alerte « autre console », procédure dans [bascule-qlc.md](bascule-qlc.md) ;
  - actions de la timeline des chants et lecture sans DAW (▶) ; planche SVG d'un chant ; aperçu 2D en direct de la scène (page Lieu) ;
  - looks à **canaux bruts** (boutons machine : fumée, hazer, lampe) ; faders de canaux sur plusieurs projecteurs (éditeur), dosables par un DCA ; DCA « playback » ; fondu d'entrée des looks ;
  - limites min/max des DCA (butée ou course réduite) ; programmes de règles (par section, par Program Change MIDI), avec clips `.alc` et fichiers `.mid` pour Ableton ;
  - presets automatiques (premier allumage d'un lieu en un clic) ;
  - SDK TypeScript et Python, OpenAPI générée ([sdk/README.md](../sdk/README.md)) ;
  - CLI `light` complète (check, selftest, import, export, pack/unpack, standby, call), avec ou sans serveur en marche ;
  - reprise après un plantage ou un redémarrage rapide (état en direct de moins de 5 min) ;
  - build de production, image Docker vérifiée ;
  - **app de barre de menus macOS** (`macos/`, comme wing-mcp-server) : démarre, arrête, recompile et relance le serveur ; un port RTP-MIDI occupé ne bloque plus le démarrage ; ouvre l'interface déjà connectée (`#token=`) ;
  - **app de la zone de notification Windows** (`windows/`, même menu) : arrête le serveur proprement en fermant son entrée standard (`LIGHT_STOP_ON_STDIN_CLOSE`), compilée par la CI (artefact `windows-menubar`) ;
  - **shows et sauvegardes** comme une console lumière (page Fichiers, `light show`, `light backup`) ;
  - **instantanés** (état complet rappelé d'un coup) et **secours complet** du Panic neutre ;
  - **utilisateurs** nommés (rôle, PIN ou mot de passe, clés de sécurité YubiKey / passkeys en option) et **OAuth** pour claude.ai, repris de wing-mcp-server ;
  - **import QLC+ guidé** (définitions `.qxf` depuis le navigateur, workspace dans le show ouvert ou dans un nouveau show) ;
  - **clic droit sur les widgets** des dashboards (cible, libellé, mode, couleur, apprentissage MIDI, retrait ; appui long sur tablette) ;
  - **droits appliqués partout** (pages, contrôles du Live, outils MCP), **éditeur de rôles**, page **Mon compte** (clés), nouvelle **mise en page** (barre latérale ; onglets sur tablette, bande qui défile sur téléphone), tour Playwright de chaque rôle (ordinateur, tablette, téléphone, anglais, show vide) ;
  - **connexion** : jeton d'authentification par défaut, PIN ou mot de passe pour un utilisateur choisi, liens de partage (utilisateur + PIN, jamais de mot de passe), essais faux limités ; `server.port` / `server.host` dans `data/machine/config.json` ; page **Connexion IA** et doc du reverse proxy ([remote-access.md](remote-access.md)) ;
  - **2026-10-16** :
    - dashboards : glisser-déposer, coins pour redimensionner, grille magnétique, jusqu'à 64 colonnes (défilement horizontal), palette, annuler/rétablir, plein écran, couleurs des widgets, appui long ;
    - séparation des deux workspaces en deux shows ; « autre console » reconnue au contenu des paquets (une autre instance sur la même machine est signalée « cette machine ») ;
    - console DMX par projecteur ; onglets sur deux lignes sur tablette ; interface entièrement traduite en anglais ; guide **Pour commencer** sur un show neuf ;
    - **sessions** gardées par empreinte et prolongées à l'usage (un redémarrage ne déconnecte plus les tablettes) ; bandeau « liaison coupée » ; retour à la connexion si la session est refusée ;
    - page Show : recherche et filtre par dossier QLC+, pastilles de couleur, faders de canaux nommés ; **suppression refusée** tant qu'un objet sert (`show.references`, `force`) ; noms en double signalés par « Vérifier le show » ;
    - **sauvegarde automatique** quotidienne (14 gardées), historique par objet borné, **versions précédentes** et **récemment supprimés** (looks, groupes, faders, dashboards) ;
    - en-têtes anti-encadrement (clickjacking) ; **journal d'activité** (qui, d'où, quoi ; la dernière semaine, gardée d'un redémarrage à l'autre ; la CLI s'y annonce) et **qui est en ligne** dans Réglages ;
    - patch : **chevauchements d'adresses** et projecteurs **sans définition** signalés (au patch, `venue.patch.check`, « Vérifier le show », page Lieu triée par adresse) ; mappings MIDI de même libellé pour des cibles différentes signalés ; mappings triés par numéro, avec recherche ; notes groupées par type ;
    - **légèreté** : `look.list` résumé par défaut (un show importé pesait près d'1 Mo, rechargé à chaque appui sur le Live), `look.get` pour un look entier, un look partiel refusé par `look.put` ; fichiers de l'interface en cache immuable ; message de validation précis (premier problème et son chemin) ;
    - **tablettes de scène** : installable sur l'écran d'accueil (manifeste, icône), écran gardé allumé en plein écran, « Rester connecté sur cet appareil » en option ; un rechargement pendant un redémarrage garde la session (« Serveur injoignable », nouvel essai) ;
    - **MCP** : instructions d'initialisation à jour (un test vérifie chaque outil cité), les **sept prompts** de la spec (`preshow_check`, `import_qlc_project`, `setup_venue`, `define_canvas`, `program_song`, `build_setlist`, `rehearsal_review`), ressources `light://rules`, `light://midi/map`, `light://osc/map`, `light://notes`, `light://log` (lues avec les droits de l'appelant) ; `light://live` dit la veille et les canaux forcés ; l'événement `light:command` allégé ;
    - **console DMX** : « pourquoi ce canal » (`dmx.explain` : projecteur, DCA, faders, looks, règles, forçage) ; les canaux forcés s'affichent dans l'en-tête de toutes les pages ; « Vérifier le show » ouvre sur un résumé ; `light activity` dans la CLI.
    - **sécurité** : « ↶ Revenir » après un Panic appuyé par erreur (une minute) ; « Vérifier le show » signale les looks qui clignotent plus de 3 fois par seconde et les canaux bruts ramenés par une règle.
  - **2026-10-17** :
    - **scène en direct** : orientation des projecteurs (public, mur de scène, jardin, cour, plafond, sol ; rotation par boutons, clavier, angle ou glisser ; `venue.fixture.orient`), **faisceaux** de la couleur de chaque projecteur jusqu'à l'impact au sol (lyres d'après le pan/tilt réellement envoyé, ouverture de l'optique de la définition), repère fixe du **strobe** en cours, **zoom** ×1 à ×4 ;
    - règles : **Strobe max (Hz)** là où la définition donne les fréquences, et « Vérifier le show » nomme les projecteurs où il reste sans effet ;
    - dashboards : boutons **à confirmer** (deux appuis pour allumer) ; le menu d'un widget tient dans l'écran ;
    - **annuler une modification** depuis sa ligne du journal d'activité (`history.undo`, bouton ↶ dans Réglages, aussi pour l'IA) ;
    - **proposer avant d'écrire** : `show.diff` (ce qu'un enregistrement changerait, champ par champ) et `light call … --check` ; **propositions** (`show.propose`) relues et appliquées tout ou rien dans la page Show, défaites et rétablies d'un coup ; droit `show:propose` pour une IA qui prépare sans écrire ;
    - lieu : **zones rectangulaires** créées depuis la page Lieu ; **placer la sélection** d'un coup le long d'un bord de zone (`venue.fixture.arrange`) ;
    - **messages du serveur en anglais** quand l'interface l'est (`core/lang.ts`, en-tête `x-light-lang`), français par défaut ;
    - **sécurité** : les règles verrouillées tiennent malgré les forçages de la console DMX ; zones **interdites aux lyres** (une lyre qui y pointe est éteinte, sauf pendant un look autorisé) ; **durée bornée** (un blinder au-dessus d'un niveau pendant N s au plus) ; **vitesse de pan/tilt**, **valeur stable** (machines jamais au tempo), **liste blanche** de plages ; règles qui **refusent** ou **demandent** avant de lancer un look, et règles **pour certains appelants** (l'IA, un rôle) ;
    - **IA en live** : retouches en direct (`light_live_adjust`) quand la régie l'active (page Show), signalée sur toutes les pages ;
    - **QR code** des liens de partage ; **vue 3D** de la scène en direct ; **tempo et ébauche des sections d'un chant depuis son enregistrement** (éditeur de chant).
  - **2026-10-21 et 22** :
    - **tempo** : suivi au **micro** (🎤 du widget Tap, phase rattrapée sans saut), tapé à la main dans le widget Tap, **source choisie** dans la page MIDI et « ↺ MIDI » quand Ableton joue sans être suivi, **horloge MIDI en sortie** (24 par temps, jamais de Start/Stop) ;
    - **DJ en OS2L** (VirtualDJ) : ses temps mènent le tempo (l'horloge MIDI et le micro restent prioritaires), un bouton lance le look de son nom, une commande numérotée passe par les mappings ; annoncé en **mDNS** (`src/core/mdns.ts`), état dans Réglages ;
    - **sortie** : état des ports des nodes (Art-Net ou sACN, DMX en sortie), **routes réglables** dans Réglages (sorties **cochées** par univers : Art-Net, sACN, **DMX USB** Open DMX ou USB Pro, à essayer avec l'interface FTDI de l'utilisateur), **couverture** (route qu'aucun node n'écoute, port que rien n'alimente) ; découverte validée sur le réseau lumière ;
    - **sécurité des définitions** : sorties de machine (fumée, bulles…) et **sélecteurs** (mode, relais, vanne) jamais poussés à fond comme des gradateurs ; étiquette **« machine »** pour les règles ;
    - **faders de canaux** : sélection en **arbre** façon QLC+ (projecteurs par adresse, canaux un par un, accès rapide, même canal partout), **dosage** du gradateur maître d'un projecteur à couleurs, **intervalle de valeurs** (repris des faders QLC+ à l'import), un DCA choisit les faders qu'il dose ; widget **grand master** ;
    - **looks** : tirages aléatoires (palette, forme `aleatoire` des lyres, ordre mélangé), fonctions des canaux bruts **par leur nom** (mode, scène de couleur) ;
    - **RTP-MIDI** : la session s'annonce par Bonjour et trouve celles du réseau (page MIDI : par appareil, Connecter, « toujours », ou adresse:port) ; port 5004 pris par le Mac : port libre suivant ;
    - **barre debout** (Lieu, Orienter : « Barre ━ / ┃ ») : une barre verticale face au public, sans changer où elle éclaire ;
    - **clic droit partout** : un look de la page Show (modifier, lancer, dupliquer, aperçu), une zone sur le plan (la modifier) ; « Déplacer les zones » pour les glisser ;
    - **groupes exclusifs comme des boutons radio** (Live, clic droit d'un bouton ou plusieurs en édition : « Exclusif avec ») : chaque groupe exclusif ne relâche que ses propres looks ;
    - **placer à plusieurs** (Lieu, « Placer ») : Ctrl/⌘, Maj ou un cadre pour choisir, déplacer ensemble, aligner, répartir ; grille magnétique et calage sur les autres ; noms du plan lisibles, jamais l'un sur l'autre ;
    - **Live, « Scène »** : le show sur le plan tel qu'il sort (dessus, face, 3D), pour répéter sans le matériel ;
    - **page Show** : éditeurs en fenêtre (plein écran sur téléphone ; un look aussi depuis le clic droit de son bouton sur le Live, où son aperçu s'affiche, et sur la scène à la demande), en-têtes des tableaux ; éditeur de pas dans l'ordre de la scène, séparé par appareil, noms au-dessus, aperçu jouable sur le plan (« Visualiser » : le brouillon calculé par le serveur, positions des lyres comprises, `look.frames`) ;
    - **entre les boutons** (page Show) : deux looks sur les mêmes projecteurs, « le dernier lancé recouvre » (par défaut) ou « valeur haute » (ils s'additionnent) ;
    - **diagnostic MIDI** : le Moniteur et `midi.journal` disent ce que chaque message a fait (mappings touchés et leur mode, commandes ✓/✗), `midi.status` mesure l'attente dans Node ; back en Rust repoussé (à décider ensemble, sur des chiffres) ;
    - **dashboards** : **sélection multiple** en édition (Ctrl/⌘ + clic, Maj + clic pour un cadre, bascules sur tablette) pour donner à plusieurs widgets la même couleur ou le même mode ; le menu d'un bouton change le **mode de chaque note MIDI** (une note de clip Ableton : « tant qu'on appuie ») ;
    - **patch** : clic droit sur un appareil (appui long sur tablette) pour le **renommer** et lui donner une **couleur de repère**, visible dans le patch, l'arbre des canaux et la scène ;
    - **interface** : menu du clic droit qui tient dans l'écran, bandeau « nouvelle version », bande de défilement en édition sur tablette ;
    - **jeton maître** renouvelable sans l'afficher (`light token --new`, appliqué par le serveur en marche) ;
    - **Ableton Link** en écoute seule : source de tempo « link », le tempo de la session et ses temps (heure de la session mesurée par les pings de Link, sans y entrer ; pas la mesure), à vérifier avec Live ;
    - **AbleSet** suivi en OSC : la section de même nom du chant de même titre démarre pendant la lecture (page MIDI, éteint par défaut) ; « ⇥ AbleSet » sur la page Chants l'envoie sur un chant.
  - **2026-10-27** : **lissage des faders**, réglé fader par fader (DCA, fader de canaux, grand master) : la sortie glisse vers la valeur demandée à tant de ms par pas (1, 2, 5, 10 ou personnalisé), à vitesse fixe ou en ease in / ease out, avec une **ghost bar** de la valeur envoyée sur le Live (topic `light:glide`) ; **aperçu des couleurs d'un look au survol** de son bouton (souris seulement).
  - **2026-11-05** : **passe d'accessibilité** de l'interface : focus du clavier visible partout, boutons à un seul signe nommés, listes vides et recherches sans résultat qui le disent, notes modifiables au clavier ([ui-dashboards](specs/ui-dashboards.md)).
  - **2026-11-11 (T6)** : **mode DMX d'un appareil** changé depuis son menu (plan avant d'écrire, report par nom de canal, un « ↶ Défaire » ; lieu partagé : un lieu pour ce show ou pour tous) et **mode de fonctionnement d'un canal** par son nom dans le panneau de l'appareil (variantes en retrait, mode en cours lu sur la sortie, look qui l'emporte nommé), **plages voisines** à gauche des faders ([venue-fixtures-stage](specs/venue-fixtures-stage.md)).
  - **2026-10-31** : **haut du Live toujours en vue** : la barre des dashboards reste collée sous l'en-tête au défilement ; 📌 pour y épingler la scène (« 📌 Épinglée », filet d'accent), et en édition les outils (épinglés par défaut) ; **faisceaux** de la scène et **aperçu au survol** coupables depuis le Live ; la scène se replie sur place et, épinglée, se redimensionne par une poignée.
  - **2026-11-08** : T2 corrigé, plus de flash en enchaînant vite les looks ; un look relancé en plein fondu repart de son niveau courant et garde sa position dans l'animation.
  - **2026-11-08 (aussi)** : **T3** — le fondu d'un look atteint ses **canaux bruts** (gradateur possédé par le look : valeur × poids une seule fois ; couleur qui suit ; canal de machine verbatim, son poids dosant le gradateur quand la couleur ne peut pas se mettre à l'échelle ; règle reprise les 10 et 11/11 après trois revues, voir [decisions.md](decisions.md))  ; **vérifié sur le matériel le 2026-11-11** ([todo.md](todo.md) T3).
  - **2026-11-09 et 10** : **T7** (inversion pan/tilt par lyre), **T17** et **T33** (dossiers de looks : tag `dossier:`, création, renommage, dissolution, sous-dossiers, glisser-déposer), **T31** (panneau de la lyre sélectionnée), **T34** (« Remplacer » une définition `.qxf` déjà présente, page Import) ; le HANDOFF en-tête (2026-10-22) n'a pas été réécrit : l'état à jour est dans [todo.md](todo.md).
  - **2026-11-11 (T35, branche `feat/t35-buttons-dca`, à essayer avant fusion)** : **changement de sortie visible** — un DCA dose la lumière de ses projecteurs quoi qu'il l'écrive, **scènes brutes comprises** (une scène de lampe sous un DCA ou un grand master < 100 % baisse désormais), par ses sous-groupes, **chaque DCA une fois** ; un look qui écrit le canal d'un fader lié à un DCA suit ce DCA ; le grand master baisse tout. La Console DMX (« pourquoi ce canal ») le montre ([groups-masters](specs/groups-masters.md), « DCA »).
  - **2026-11-11 (T5, branche `feat/t5-fadeable-tracks`, à essayer avant fusion)** : **pistes fondables** — sur un appareil où on les active (menu de l'appareil → « Transitions… », ou `venue.tracks.put`), chaque canal coché suit les fondus et les autres sautent (à mi-fondu dans un enchaîné) ; liste par modèle, surchargeable par appareil ; les sauts connus L1-L3 et L8 du T3 disparaissent sur ces appareils ; sans activation, rien ne change.
  - **2026-11-16 (T20b livraison 1 et T40, branche `feat/t20b-library`, à essayer avant fusion)** : page **Bibliothèque** (définitions filtrées, doublons, duplication, suppression vers une corbeille, fusion en gardant un fichier ou par **alias**), dossier du lieu lu **avant** `data/fixtures/` ; « Remplacer » à l'import compare désormais par modèle ([venue-fixtures-stage](specs/venue-fixtures-stage.md), « Bibliothèque »). L'éditeur de définition vient avec T39.
  - **2026-11-21 (T23)** : **Lieu → Placer par visées communes**. L’assistant mémorise les visées, accepte les repères mesurés et les placements relatifs entre lyres ou par rapport à un repère fixe. Le résultat métrique est prévisualisé sur le plan, puis appliqué au patch avec annulation. Essai sur de vraies lyres à faire ([lieu et projecteurs](specs/venue-fixtures-stage.md#placer-les-lyres-par-visées-communes-t23)).
  - **2026-11-21 (T30)** : le parcours **Installation rapide (sans mètre)** de l’assistant part des positions à l’œil et des repères du plan. L’application peut redimensionner le plan et ses zones après aperçu et confirmation. Le patch garde les marges et la visée affiche son écart estimé. Essai sur de vraies lyres à faire ([lieu et projecteurs](specs/venue-fixtures-stage.md#installation-rapide-sans-mètre-t30)).
  - **2026-11-21 (T50)** : transfert sélectif de l’installation complète depuis **Fichiers**, en CLI (`light install export|import`) et dans les SDK. L’archive `.lightinstall` distingue les données du show, les réglages et les secrets. La restauration prévisualise les changements et garde une copie de sécurité. Voir [data-cli-sdk](specs/data-cli-sdk.md#shows-et-sauvegardes-v1-comme-une-console-lumière).
  - **2026-11-21 (T56)** : dans **Lieu → Ajouter un appareil**, le choix du mode compare l’empreinte DMX au patch, alias compris. Le détail affiche les canaux, les têtes et les plages de fonctions avant l’ajout ([lieu et projecteurs](specs/venue-fixtures-stage.md)).
  - **2026-11-21 (T29)** : l’éditeur de look lie des sous-looks avec relance, fondus et tempo réglables par parent. Le dernier parent lancé pilote une instance partagée et l’interface nomme le gagnant quand les réglages diffèrent. Les rappels restaurent les liens actifs et leurs restrictions ([moteur](specs/engine-effects-timing.md#sous-looks-t29)).
  - **2026-11-21 (T39, premier lot)** : la **Bibliothèque** ouvre les définitions QXF en création, en copie privée ou depuis un fichier importé. L’éditeur vérifie les canaux et modes, puis propose l’aperçu et l’historique des versions. Le report offre une application et une restauration des changements réversibles des modes patchés. Les corrections du lieu et les essais DMX restent à ajouter ([lieu et projecteurs](specs/venue-fixtures-stage.md#fixtures)).
  - **2026-11-21 (T19, éditeur et archives de show)** : une plage DMX accepte une image PNG ou SVG dans la Bibliothèque. Elle garde sa référence si l’image manque et permet son remplacement. Les images utilisées accompagnent les définitions dans les archives `.lightshow`. Les aperçus des looks et du plan restent à brancher ([lieu et projecteurs](specs/venue-fixtures-stage.md#fixtures)).
- **Interface web** : Live (dashboards modulables), Chants (avec l'éditeur de chants et de setlists), Show (avec l'éditeur de looks), Lieu, Console DMX, MIDI (dont Web MIDI), OSC, Import, Notes, Réglages ; FR/EN. **Testée dans Chromium headless** avec Playwright (`npm run test:ui`, `test/ui/` ; `UI_PORT=<port>` si 8799 est pris ; `UI_ARTNET_PORT`, 16455 par défaut, pour sa sortie Art-Net ; `UI_SKIP_BUILD=1` sert `web/dist` tel quel sans le reconstruire, pour lancer deux suites en même temps sur des ports différents : faire `npm run build -w web` une fois avant, puis passer `UI_SKIP_BUILD=1` aux deux, sinon chaque démarrage vide `web/dist` sous l'autre suite) : connexion par PIN, looks et exclusivité, Panic, fader de groupe, console DMX, chants, toutes les pages en FR/EN, éditeur de dashboard, pad XY des lyres, éditeur de looks (aperçu et pas), éditeur de chants et de setlists, éditeurs de groupes/DCA, de faders de canaux, de règles et de mappings MIDI (avec « Apprendre », programmes par note), boutons de dashboard marche/arrêt, tant qu'on appuie ou déclencher, toutes les pages au format tablette, calibration des lyres, orientation des projecteurs sur la scène en direct, boutons à confirmer, refus d'écriture pour un bénévole. Les captures vont dans `test-results/` (à regarder après chaque changement visuel).

## Prochaines étapes
0. **Chantier en cours (2026-11-08)** : retours des essais avec de vraies lyres. Reprise par un agent IA : [plan-agent.md](plan-agent.md) (brief, pièges, état), [todo.md](todo.md) (36 tâches, T1 à T36, classées et en phases) et [plan-t2.md](plan-t2.md) (premier chantier de code, **fait et revu**, tests verts, commité sur `fix/t2-look-restart-mid-fade` ; essai sur la sortie locale fait, pas encore sur les vraies lyres). Depuis, T5, T6, T13, T15b, T35 et T25 (couche Mouvement, lots 1 à 6), ainsi que T26 (verrou « Figer les lyres », lots 1 à 4), T24 (cible 3D, lots 1 à 4), T32 (positions nommées), T8 (calibration manuelle) et l'export `.qxf` (T20) sont faits et commités sur la même branche ; essais sur les vraies lyres à faire ; prochaines tâches : à choisir avec l'utilisateur (T27, T28, T29, T39…).
1. **L'utilisateur** :
   - tests matériel (prototypes) ;
   - `.qxf` personnels dans `data/fixtures/`, import de son workspace puis auto-test ;
   - premier coup d'œil à l'interface dans un navigateur ;
   - répétition v0 avec QLC+ en secours, en suivant [bascule-qlc.md](bascule-qlc.md).
2. Corriger d'après ses retours. **Demandes de l'utilisateur du 2026-10-15, pas encore faites** :
   - **interface** : retours de l'utilisateur sur la nouvelle mise en page, les couleurs et l'édition des dashboards.
   - choisi par l'utilisateur le 2026-10-16 : la liste des utilisateurs à PIN reste visible sur l'écran de connexion, même depuis l'adresse publique (depuis le 2026-12-04, les comptes à mot de passe y figurent aussi, avec la sorte de secret attendue).
3. Plus tard (roadmap) : Max for Live, RDM (l'IA en live, les comptes, le QR, la vue 3D, le tempo depuis l'audio, le tempo au micro, OS2L, l'horloge MIDI en sortie, le suivi d'AbleSet et la phase d'Ableton Link sont faits ; le suivi d'AbleSet reste à essayer sur la régie, où AbleSet est installé).

## Démarrer
```bash
npm install && npm install-scripts approve esbuild @julusian/midi @serialport/bindings-cpp && npm rebuild esbuild @julusian/midi @serialport/bindings-cpp
npm run build:web
npm run light -- pin regisseur 1234     # définir un PIN
npm run serve                            # http://localhost:8790 ; MCP sur /mcp (jeton : npm run light -- token)
```
Fichiers à déposer (hors git) : définitions `.qxf` dans `data/fixtures/`, workspace QLC+ dans `data/imports/`, coquille Ableton dans `data/private/shell.adg`.

## Règles pour les agents qui implémentent
- **Réutiliser avant d'écrire** : chercher les commandes, sélecteurs, utilitaires et schémas existants avant d'en créer. Aucune duplication. Les outils MCP, les routes OSC et HTTP et la CLI sont de minces adaptateurs sur la couche de commandes.
- **Confidentialité (dépôt public)** : aucune donnée ni intégration privée de l'utilisateur dans le dépôt. Pas de nom de lieu, d'événement, de chant ou de personne, pas d'IP, ni dans le code, ni dans la doc, ni dans les commits ou les exemples. Le privé passe par `data/plugins/` ou un dossier privé, tous deux exclus de git. **Faire un grep de contrôle avant chaque commit.**
- L'espace de travail lumière de l'utilisateur (sa référence QLC+/Ableton) est **privé**. Son chemin n'est pas noté ici : le demander à l'utilisateur, ou consulter la mémoire locale de l'agent.
- Répondre à l'utilisateur **en français**.

## Profil de l'utilisateur
- Lumière de scène avec des **chants** : setlists, sections, presets de chant.
- **Ableton Live 12 Standard** (bus IAC, MIDI clock, racks générés), AbleSet.
- Utilise aujourd'hui **QLC+**, avec des `.qxw` générés par scripts, `make` et git, et des tests MIDI de bout en bout. Utilise déjà des agents IA pour générer ses configurations.
- Connaît un logiciel de contrôle DMX grand public et un contrôleur matériel de performance. Veut la souplesse de l'un et le côté « performance » de l'autre.
- Veut que l'IA comprenne la scène, et une doc soignée.

## Décisions
Le journal complet et daté est dans [decisions.md](decisions.md). Résumé :

| Sujet | Décision |
|---|---|
| Architecture | wing-mcp-server : Node/TS, `core` + plugin `light`, une seule couche de commandes |
| Jalon | Prototypes, puis **v0 « prochain culte »** (QLC+ en secours), puis phases en parallèle |
| Hébergement | **Natif sur le Mac en v1.** Linux, Pi et Docker en serveur distant via RTP-MIDI |
| Dimensionnement | 16 univers, 5 écrans ou plus ; MIDI → DMX < 10 ms |
| Sortie | Art-Net 4 (découverte) et sACN |
| Données | Machine / lieu / show ; dossier texte (git) et archive `.lightshow` ; CLI `light` et SDK |
| Lieu | Fixtures OFL et `.qxf`, scène 2D, **canevas et rendu par lieu** (central) |
| Effets | Techniques à pas (attaque, cadence, aléatoire pondéré) **et** formes d'onde |
| Groupes | **Objet Groupe unifié** : sous-groupes, master proportionnel, exclusif, limites, presets inclus ou exclus |
| Règles | 3 niveaux en v1, zones protégées, drapeaux de section, scènes sans intensité par défaut, politique strobe |
| MIDI | Déclencher / Latch / Momentané ; choix des entrées, auto-détection, profils local ↔ RTP ; registre de notes ; retour sur port distinct |
| Ableton | MIDI Effect Rack (coquille), Live Set, suivi d'AbleSet en OSC. Max for Live plus tard |
| OSC | v1, avec explorateur d'adresses et table exportable |
| Chants | Grille, boutons et/ou timeline (SPP), setlist, feuille de conduite, planche |
| Existant | Import `.qxw` puis reconstruction en techniques |
| UI | Dashboards modulables, groupes de widgets, FR + EN, console DMX, éditeurs |
| Rôles | Utilisateurs nommés (rôle, PIN ou mot de passe, clés de sécurité en option), jeton par défaut, liens de partage et leur QR code, OAuth pour les clients IA |
| IA | **Conception d'abord** (MCP, lint, selftest). Live plus tard |
| Panic | « Panic neutre » : rappelle l'instantané de secours (état complet), sinon le look de secours, sinon Blackout ; plus un bouton « Blackout » |
| Dépôt | Public, open source, **licence MIT** |

## Questions encore ouvertes
Aucune. Toutes les décisions de conception sont prises ([decisions.md](decisions.md)). La suite attend le feu vert de l'utilisateur pour l'étape 0.

## Carte de la documentation
- [bascule-qlc.md](bascule-qlc.md) : **procédure de bascule avec QLC+** (sortie en veille, secours).
- [tests-mac.md](tests-mac.md) : **protocole de tests pour un agent Claude sur le Mac de régie** (MIDI, Ableton, Art-Net, import réel, auto-test).
- [install.md](install.md) : **installation et premiers pas** (Mac, Docker/Pi, import QLC+, MIDI, Ableton, IA).
- [../macos/README.md](../macos/README.md) : **app de barre de menus** (Mac de régie).
- [../windows/README.md](../windows/README.md) : **app de la zone de notification** (PC Windows).
- [install-npm.md](install-npm.md) : **installation depuis GitHub Packages** (paquet publié à chaque commit de `main` dont la CI passe ; image Docker sur GHCR).
- [roadmap.md](roadmap.md) : prototypes, v0, phases, plus tard.
- [todo.md](todo.md) : **liste de travail courante** (retours des essais avec les lyres).
- [plan-agent.md](plan-agent.md) : **brief de reprise pour une IA** (règles, pièges, plan par phases, état).
- [plan-t2.md](plan-t2.md) : **plan détaillé et revu du premier chantier de code (T2)**, implémenté, commité et essayé sur la sortie locale.
- [decisions.md](decisions.md) : journal daté des décisions.
- [glossaire.md](glossaire.md) : vocabulaire du projet.
- [architecture.md](architecture.md) : principes, arborescence, données, WS, pipeline, auth, déploiement.
- Specs :
  - [output-artnet-sacn](specs/output-artnet-sacn.md) ;
  - [venue-fixtures-stage](specs/venue-fixtures-stage.md) (lieu, scène, canevas) ;
  - [engine-effects-timing](specs/engine-effects-timing.md) ;
  - [groups-masters](specs/groups-masters.md) ;
  - [rules-limits](specs/rules-limits.md) ;
  - [midi](specs/midi.md) (et OSC, Ableton) ;
  - [presets-songs-notes](specs/presets-songs-notes.md) ;
  - [ui-dashboards](specs/ui-dashboards.md) ;
  - [mcp](specs/mcp.md) ;
  - [plugins](specs/plugins.md) ;
  - [data-cli-sdk](specs/data-cli-sdk.md).
- [research/](research/README.md) : archives de recherche (logiciels existants, retours utilisateurs, retour d'expérience de l'utilisateur, analyse critique).

## Référence wing-mcp-server (ce qu'on sait)
- `src/index.ts` contient `bootstrap()` : ConfigStore (`data/config.json`, `MCP_CONFIG_PATH`), EventBus, le plugin, ToolVisibilityController, McpGatewayServer (HTTP), McpRuntime.
- `src/core/` : `auth, config-store, env, event-bus, health, http-body, http-errors, mcp-gateway-server, mcp-runtime, mcp-server-factory, oauth, passkeys, plugin, rate-limit, security-config, stdio-endpoint, throttle, tool-catalogue, tool-recorder, tool-visibility(-controller), transport-config, ws-codec, ws-hub, ws-rest`.
- `McpPlugin` : `id, name, start, stop, getHealth, registerTools(server), getInstructions?, getConfigSchema, getConfig, setConfig, registerHttpRoutes?(router), getToolCatalogue?, liveTopics?`.
- Le code source n'a pas été lu en détail (`gh` est absent) : on le clonera en phase 1.
