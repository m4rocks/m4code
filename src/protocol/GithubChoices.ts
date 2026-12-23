// The protocol types: edited by hand, shared by the host and the client.
import type { GithubLabel } from "./GithubLabel";
import type { GithubMilestone } from "./GithubMilestone";
import type { GithubUser } from "./GithubUser";

/**
 * `github.choices`: what the labels, people and milestone pickers offer.
 */
export type GithubChoices = { labels: Array<GithubLabel>, 
/**
 * Who can be assigned, or asked for a review.
 */
people: Array<GithubUser>, milestones: Array<GithubMilestone>, };
