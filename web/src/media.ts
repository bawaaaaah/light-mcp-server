/**
 * What makes the Live a phone (docs/specs/ui-dashboards.md, decision of 2026-12-01): a narrow window, or a touch screen
 * that is low and not wide, i.e. a phone held sideways (844 x 390). A touch screen higher than 500 px, or wider than
 * 950 px (a tablet held sideways with its keyboard up, 1180 x 480), is a tablet. The same query is written in
 * web/src/styles.css (CSS cannot import it): change both together.
 */
export const PHONE_QUERY = "(max-width: 600px), (pointer: coarse) and (max-height: 500px) and (max-width: 950px)";
