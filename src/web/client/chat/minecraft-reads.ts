import { createContext, useContext } from "react";
import { chatFetch, chatJson } from "./api.js";

// All reads in a mounted menu, including textures and scrollback, use the
// same account. Owner actions always use the signed-in chat API separately.
export const ownerMinecraft = { endpoint: "/api/chat/toybox/minecraft", fetch: chatFetch, json: chatJson };
export const MinecraftReads = createContext(ownerMinecraft);
export const useMinecraftReads = () => useContext(MinecraftReads);
