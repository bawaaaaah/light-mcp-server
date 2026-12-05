/** Suggested entries use the corresponding enums in QLC+'s fixture.xsd.
 * The editor keeps the inputs free-form for existing vendor definitions. */
export const fixtureTypes = [
  "Moving Head", "Scanner", "Color Changer", "Dimmer", "LED Bar (Beams)", "LED Bar (Pixels)", "Effect", "Fan",
  "Flower", "Hazer", "Laser", "Smoke", "Strobe", "Other",
] as const;

export const channelGroups = [
  "Intensity", "Pan", "Tilt", "Colour", "Gobo", "Shutter", "Beam", "Prism", "Speed", "Effect", "Maintenance", "Nothing",
] as const;

export const ledComponents = [
  "Red", "Green", "Blue", "White", "Amber", "UV", "Cyan", "Magenta", "Yellow", "Lime", "WarmWhite", "ColdWhite",
] as const;

export const channelPresets = [
  "IntensityMasterDimmer", "IntensityMasterDimmerFine", "IntensityDimmer", "IntensityDimmerFine",
  ...ledComponents.map((component) => `Intensity${component}`),
  "PositionPan", "PositionPanFine", "PositionTilt", "PositionTiltFine", "SpeedPanTiltSlowFast", "SpeedPanTiltFastSlow",
  "ColorWheel", "ColorWheelFine", "ColorMacro", "GoboWheel", "GoboIndex", "GoboIndexFine",
  "ShutterStrobeSlowFast", "ShutterStrobeFastSlow", "BeamFocusNearFar", "BeamFocusFarNear", "BeamFocusFine",
  "BeamZoomSmallBig", "BeamZoomBigSmall", "BeamZoomFine", "PrismRotationSlowFast", "PrismRotationFastSlow", "NoFunction",
] as const;

export const capabilityPresets = [
  "ColorMacro", "ColorDoubleMacro", "ColorWheelIndex", "GoboMacro", "GoboShakeMacro", "GenericPicture",
  "ShutterOpen", "ShutterClose", "StrobeSlowToFast", "StrobeFastToSlow", "StrobeRandom", "StrobeFrequency", "StrobeFreqRange",
  "RotationStop", "RotationIndexed", "RotationClockwise", "RotationCounterClockwise", "NearToFar", "FarToNear", "SmallToBig",
  "BigToSmall", "PrismEffectOn", "PrismEffectOff", "LampOn", "LampOff", "ResetAll", "ResetPanTilt", "ResetEffects",
] as const;

export const colours = ["Generic", "Red", "Green", "Blue", "Cyan", "Magenta", "Yellow", "Amber", "White", "UV", "Lime", "Indigo"] as const;
