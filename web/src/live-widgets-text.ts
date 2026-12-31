/**
 * The Live's widgets, menu and edit mode: texts added by the interface review. Apart from i18n.ts so that the page's
 * own files stay small; `en` must have the same keys as `fr`.
 */
export const liveWidgetsFr = {
  /** The song navigation steps through the sections of the current song. */
  prevSection: "Section précédente",
  nextSection: "Section suivante",
  noSongHelp: "Aucun chant sélectionné : lancer une section d'un chant pour naviguer.",
  /** A section widget not bound to a section yet. */
  sectionUnbound: "Section à choisir",
  sectionUnboundHelp: "Aucune section choisie : modifier le widget pour en lier une.",
  /** « Chant : section » in the section picker. */
  sectionOf: "{song} : {section}",
  /** What a picker offers when the show has nothing to bind, and where to make it. */
  noTarget: {
    looks: "Aucun look à lier : en créer dans Show.",
    groups: "Aucun groupe à lier : en créer dans Show.",
    faders: "Aucun fader de canaux à lier : en créer dans Show.",
    snapshots: "Aucun instantané à lier : en enregistrer dans Show.",
    targets: "Aucune cible 3D à lier : en créer dans Lieu.",
    positions: "Aucune position nommée à lier : en créer dans Show.",
    sections: "Aucune section à lier : créer un chant dans Chants.",
  },
  /** A widget bound to nothing: for whoever may choose, and for whoever may not. */
  unbound: "Pas de cible",
  /** What the empty frame says for whoever may choose: short, the whole sentence is in its title. */
  pickTarget: "Cible à choisir",
  /** The songs could not be read: the section picker says why. */
  songsUnreadable: "Chants illisibles : {message}",
  unboundEdit: "Pas de cible : clic droit (appui long sur tablette) pour en choisir une",
  /** After « Retirer du dashboard »: said, and given back. */
  widgetRemoved: "Widget retiré du dashboard.",
  undoRemove: "Annuler",
  closeMessage: "Fermer le message",
  /** The edit mode's own buttons. */
  save: "Enregistrer",
  saveHelp: "Enregistrer la disposition et quitter le mode édition",
  leave: "Quitter sans enregistrer",
  leaveHelp: "Quitter le mode édition sans enregistrer les changements",
  leaveConfirm: "Quitter sans enregistrer ? Les changements de la disposition seront perdus.",
  changedElsewhere: "Modifié ailleurs pendant votre édition : {names}. Votre brouillon est gardé : ✔ l'enregistre par-dessus, ✕ l'abandonne.",
  newerElsewhere: "Dashboard modifié ailleurs.",
  deletedElsewhere: "Ce dashboard a été supprimé ailleurs : rechargez.",
  widgetDeletedElsewhere: "Ce widget a été retiré ailleurs.",
  undoLayout: "Défaire",
  /** The Live's bar. */
  editLayout: "Modifier la disposition",
  fullScreenExit: "Quitter le plein écran",
  fullScreenExitHelp: "Quitter le plein écran et revenir aux menus",
  readOnly: "Lecture seule : les commandes sont grisées.",
  /** The tempo widget. */
  bpmRange: "Tempo : entre 20 et 400 BPM.",
  clockMissing: "Horloge MIDI absente : le tempo n'est pas suivi depuis Ableton.",
  /** « ■ Tout arrêter », as in the palette. */
  stopAll: "Tout arrêter",
  /** The edit panel's arrows. */
  moveLeft: "Déplacer à gauche",
  moveRight: "Déplacer à droite",
  moveUp: "Déplacer vers le haut",
  moveDown: "Déplacer vers le bas",
  narrower: "Rétrécir",
  wider: "Élargir",
  shorter: "Raccourcir",
  taller: "Allonger",
  removeWidgetEdit: "Retirer le widget",
  place: "Position {x}, {y}, taille {w} sur {h}",
  /** A list still being read, shown on a widget instead of a red frame. */
  reading: "Lecture…",
  /** In the title of a DCA's level: its limits. */
  limitsRange: "Limites :",
  /** The « ↕ » after a DCA's range: its whole travel is brought between the limits (`scale` mode). */
  scaleTravel: "course réduite",
  scaleTravelHelp: "Course réduite : toute la course du fader va de {min} à {max} %.",
};

export const liveWidgetsEn: typeof liveWidgetsFr = {
  prevSection: "Previous section",
  nextSection: "Next section",
  noSongHelp: "No song selected: start a song's section to navigate.",
  sectionUnbound: "Pick a section",
  sectionUnboundHelp: "No section chosen: edit the widget to bind one.",
  sectionOf: "{song}: {section}",
  noTarget: {
    looks: "No look to bind: create one in Show.",
    groups: "No group to bind: create one in Show.",
    faders: "No channel fader to bind: create one in Show.",
    snapshots: "No snapshot to bind: save one in Show.",
    targets: "No 3D target to bind: create one in Venue.",
    positions: "No named position to bind: create one in Show.",
    sections: "No section to bind: create a song in Songs.",
  },
  unbound: "No target",
  pickTarget: "Pick a target",
  songsUnreadable: "Songs unreadable: {message}",
  unboundEdit: "No target: right-click (long press on a tablet) to choose one",
  widgetRemoved: "Widget removed from the dashboard.",
  undoRemove: "Undo",
  closeMessage: "Close the message",
  save: "Save",
  saveHelp: "Save the layout and leave edit mode",
  leave: "Leave without saving",
  leaveHelp: "Leave edit mode without saving the changes",
  leaveConfirm: "Leave without saving? The layout changes will be lost.",
  changedElsewhere: "Changed elsewhere while you were editing: {names}. Your draft is kept: ✔ saves over it, ✕ throws it away.",
  newerElsewhere: "Dashboard changed elsewhere.",
  deletedElsewhere: "This dashboard was deleted elsewhere: reload.",
  widgetDeletedElsewhere: "This widget was removed elsewhere.",
  undoLayout: "Undo",
  editLayout: "Edit the layout",
  fullScreenExit: "Leave full screen",
  fullScreenExitHelp: "Leave full screen and get the menus back",
  readOnly: "Read only: the controls are greyed out.",
  bpmRange: "Tempo: between 20 and 400 BPM.",
  clockMissing: "MIDI clock missing: the tempo is not followed from Ableton.",
  stopAll: "Stop all",
  moveLeft: "Move left",
  moveRight: "Move right",
  moveUp: "Move up",
  moveDown: "Move down",
  narrower: "Make narrower",
  wider: "Make wider",
  shorter: "Make shorter",
  taller: "Make taller",
  removeWidgetEdit: "Remove the widget",
  place: "Position {x}, {y}, size {w} by {h}",
  reading: "Reading…",
  limitsRange: "Limits:",
  scaleTravel: "reduced travel",
  scaleTravelHelp: "Reduced travel: the whole travel of the fader goes from {min} to {max} %.",
};
