import { fixtureUuid } from "./uuid-fixtures.js";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { GenerativeResponse } from "../../src/web/client/openui-response.js";
import { bindChatRequests, chatApi, chatFetch } from "../../src/web/client/chat/api.js";
import { savedRestaurantOpenUi } from "./openui-saved-fixture.js";
import "../../src/web/client/style.css";

const imageSource = { threadId: fixtureUuid(7), source: { url: chatApi.fileUrl, fetch: chatFetch } };
const visuals = `root = Stack([Grid([Image("file:${fixtureUuid(42)}", "A saved route photograph", "Photograph attached to this chat"), Card("At a glance", [Metric("Distance", "9 km", "Valley route"), Metric("Time", "3 hours", "With breaks")])]), BarChart("Walking distance", ["Valley", "Ridge"], ["9", "14"], "km"), Steps("Day plan", ["09:00 · Trailhead", "12:00 · Lake"], ["Start the walk", "Pause for lunch"]), Button("Compare the climbs", "Compare the elevation gain of these routes.")])`;
const examples: Record<string, string> = {
  visuals,
  restaurants: savedRestaurantOpenUi,
  explanation: [
    'root = Stack([why, keys, picks])',
    'why = Flow("How the weak keys became trusted", [FlowStep("Strong keys generated", "eMudhra generated strong keys inside hardware security modules.", "default"), FlowStep("Export script bug", "A change to the key-generation script produced a second key set with extremely low entropy.", "issue"), FlowStep("Wrong keys selected", "The weak keys had similar labels and were used for certificate signing requests.", "warning"), FlowStep("Certificates became trusted", "The root CA signed the weak public keys, so they joined trusted certificate chains.", "default")], "Nobody needed to steal a key: it could be recomputed from public certificates.")',
    'keys = StatGrid("Actual private key values", [Stat("4", "", "issue"), Stat("56", "", "issue"), Stat("66", "", "issue"), Stat("115", "", "issue"), Stat("155", "", "issue"), Stat("156", "", "issue"), Stat("230", "", "issue"), Stat("237", "", "issue")], "All eight keys were smaller than 256, requiring at most 256 guesses per key.")',
    'picks = ItemList("Other places worth trying", [broiler, lamar, garlic])',
    `broiler = Item("Broiler Bay Hamburgers", "file:${fixtureUuid(42)}", ["Burgers", "$$"], "Old-school local burger shop. Try a cheeseburger with homemade onion rings.", [Link("Example guide", "https://www.example.org/broiler-bay")])`,
    'lamar = Item("La Mar Cocina Peruana", "", ["Peruvian", "$$$$", "Lincoln Square"], "Excellent for ceviche, seafood and a more interesting upscale dinner.", [Link("Example review", "https://reviews.example.com/la-mar"), Link("Map", "https://www.openstreetmap.org/search?query=La%20Mar%20Bellevue")])',
    'garlic = Item("Garlic Crush", "", ["Mediterranean", "$$"], "Fast and casual. Chicken shawarma, kebab plates and their signature garlic sauce.", [])',
  ].join("\n"),
  unsafe: `root = Stack([Image("file:${fixtureUuid(43)}", "Unsafe format", "Description remains available")])`,
  denied: `root = Stack([Image("file:${fixtureUuid(44)}", "Private picture", "Description remains available")])`,
  expired: `root = Stack([Image("file:${fixtureUuid(45)}", "Expired account", "Description remains available")])`,
  slow: `root = Stack([Image("file:${fixtureUuid(46)}", "Slow picture", "Description remains available")])`,
  sandbox: `root = Stack([Image("file:${fixtureUuid(47)}", "Sleeping sandbox", "Description remains available")])`,
  large: `root = Stack([Image("file:${fixtureUuid(48)}", "Large picture", "Description remains available")])`,
  broken: `root = Stack([Image("file:${fixtureUuid(49)}", "Broken picture", "Description remains available")])`,
  malicious: 'root = Stack([Image("https://outside.invalid/track.png", "External picture", "Never load this")])',
  partial: `root = Stack([Image("file:${fixtureUuid(42)}",`,
  literal: 'root = Stack([Text("<script>window.injected = true</script>")])',
};

function Fixture() {
  const [example, setExample] = useState("visuals");
  const [enabled, setEnabled] = useState(true);
  const [authenticated, setAuthenticated] = useState(true);
  const [lastAction, setLastAction] = useState("");
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const listener = () => setExpired(true);
    window.addEventListener("chat-session-expired", listener);
    return () => window.removeEventListener("chat-session-expired", listener);
  }, []);
  return <main style={{ maxWidth: 720, margin: "0 auto", padding: 16 }}>
    <h1>OpenUI browser fixture</h1>
    <p>Complete fallback: The valley route is 9 km and takes 3 hours with breaks. The ridge route is 14 km. Start at 09:00, then pause by the lake at noon. The picture shows the saved route.</p>
    <label>Example <select aria-label="Example" value={example} onChange={event => setExample(event.target.value)}>{Object.keys(examples).map(name => <option key={name}>{name}</option>)}</select></label>
    <label><input type="checkbox" checked={authenticated} onChange={event => setAuthenticated(event.target.checked)} />Image access</label>
    <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />Show UI</label>
    <output aria-label="Last action">{lastAction}</output>
    <output aria-label="Session status">{expired ? "expired" : "active"}</output>
    {enabled && <GenerativeResponse source={examples[example] ?? ""} onAction={setLastAction} imageSource={authenticated ? imageSource : undefined} />}
  </main>;
}

bindChatRequests(1001);
const root = document.getElementById("root");
if (!root) throw new Error("Fixture root is missing");
createRoot(root).render(<StrictMode><Fixture /></StrictMode>);
