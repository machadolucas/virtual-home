"use client";

import { createContext, useContext, type ReactNode } from "react";

export type NameplatePick = { locked: boolean; stage: (field: "modelName" | "serialNumber", text: string) => void };
export const Nameplate = createContext<{ pick?: NameplatePick; editor: ReactNode } | undefined>(undefined);
export function useNameplateReview() { return useContext(Nameplate); }
