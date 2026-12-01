/**
 * What makes the Live a phone (docs/specs/ui-dashboards.md, decision of 2026-12-01): a narrow window, or a touch screen
 * that is low, i.e. a phone held sideways (844 x 390). A tablet is a touch screen higher than 500 px. The same query is
 * written in web/src/styles.css (CSS cannot import it): change both together.
 */
export const PHONE_QUERY = "(max-width: 600px), (pointer: coarse) and (max-height: 500px)";
