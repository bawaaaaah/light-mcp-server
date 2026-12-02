# Recherche : archives

Ces documents sont des **archives** : ils expliquent d'où viennent les décisions. L'état de référence, ce sont les specs et [decisions.md](../decisions.md).

- [retour-experience-utilisateur.md](retour-experience-utilisateur.md) : **analyse de la méthode actuelle de l'utilisateur** (QLC+ généré, racks Ableton, AbleSet, tests de bout en bout). C'est la source la plus importante.
- [critique-2026-10-13.md](critique-2026-10-13.md) : analyse critique du projet et réponses adoptées.
- [software-survey.md](software-survey.md) : tour d'horizon (QLC+, logiciels de contrôle DMX grand public, contrôleur matériel de performance, logiciel DJ, consoles et logiciels de pupitre, logiciel libre, AbleSet, Companion, visualiseurs web).
- [user-feedback.md](user-feedback.md) : 20 douleurs utilisateurs des logiciels existants, et la réponse prévue pour chacune.
- [sources.md](sources.md) : liens.
- `proto-*.md` (à venir) : résultats des prototypes de l'étape 0.

## Ce que la recherche a apporté aux specs
| Apport | Origine | Spec |
|---|---|---|
| Pilotage **OSC** en v1, avec explorateur d'adresses (AbleSet plus tard) | Companion, AbleSet | [midi](../specs/midi.md) |
| Export **MIDI Effect Rack** nommé, générateur de Live Set ; Max for Live plus tard | un logiciel de contrôle DMX sur Mac (Live Triggers), retour d'expérience | [midi](../specs/midi.md) |
| Modèle d'effets à pas : *width*, groups, blocks, wings, shuffle | une console haut de gamme | [engine](../specs/engine-effects-timing.md) |
| Deux couches d'effet par module, palette de 20 couleurs par groupe, boutons flash, presets automatiques | un contrôleur matériel de performance | [engine](../specs/engine-effects-timing.md), [presets](../specs/presets-songs-notes.md) |
| Zones protégées, masques par section | un logiciel d'éclairage pour DJ (douleur) | [règles](../specs/rules-limits.md) |
| `schemaVersion`, migrations, backups | QLC+ (douleur) | [données](../specs/data-cli-sdk.md) |
| Widgets liés à des groupes, reciblage en masse ; exclusivité indépendante de l'UI | QLC+ (douleur) | [ui](../specs/ui-dashboards.md), [groupes](../specs/groups-masters.md) |
| Effets toujours paramétriques, copier-coller d'attributs entre types | un logiciel de contrôle DMX grand public (douleur), un logiciel de contrôle DMX sur Mac | [engine](../specs/engine-effects-timing.md) |
| NRPN, 14 bits, canal réservé | un plugin DMX de station audio | [midi](../specs/midi.md) |
| Overlay de playbacks, tracking et release | un logiciel de pupitre | [ui](../specs/ui-dashboards.md), [engine](../specs/engine-effects-timing.md) |
| Boucles de N mesures | un logiciel d'éclairage pour DJ | [engine](../specs/engine-effects-timing.md) |
| Références pour la future vue 3D : ASLS Studio, Beam ; architecture proche : qmsk/dmx | — | [lieu](../specs/venue-fixtures-stage.md) |

## Non retenu pour l'instant
- Analyse audio automatique (un logiciel d'éclairage pour DJ, jugée imprécise) : plugin plus tard.
- Pixel mapping vidéo complet (logiciels grand public et de pupitre).
