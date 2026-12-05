// SPDX-License-Identifier: Apache-2.0
// /skills' route entry: the page lives in SkillsPage.tsx, fetched when the app is idle.
import { PageStandIn, routeChunk } from "./routeChunk";

const chunk = routeChunk(() => import("./SkillsPage"));

export function Skills() {
  const m = chunk.use();
  return m ? <m.Skills /> : <PageStandIn className="skills-page" title="Skills" />;
}
