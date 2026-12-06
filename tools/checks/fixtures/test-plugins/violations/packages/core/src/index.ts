// A production module that reaches the test kit (`@capybara-hq/testing` in a comment is fine).
import { withFixturePurposes } from "@capybara-hq/testing"; // MARK static-import

export const purposes = withFixturePurposes;
export const later = () => import("@capybara-hq/testing"); // MARK dynamic-import
