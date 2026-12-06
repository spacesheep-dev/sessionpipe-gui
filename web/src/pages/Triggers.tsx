// SPDX-License-Identifier: Apache-2.0
// /triggers' route entry: the page lives in TriggersPage.tsx, fetched when the app is idle.
import { PageStandIn, routeChunk } from "./routeChunk";

const chunk = routeChunk(() => import("./TriggersPage"));

export function Triggers() {
  const m = chunk.use();
  return m ? <m.Triggers /> : <PageStandIn className="triggers-page" title="Triggers" />;
}
