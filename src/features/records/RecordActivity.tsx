"use client";
import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";
const RecordActivity=createContext(true);
export function RecordActivityProvider({active,children}:{active:boolean;children:ReactNode}){return <RecordActivity.Provider value={active}>{children}</RecordActivity.Provider>;}
/** Expensive previews stop when their record or originating hub is parked behind another record. */
export function useRecordActivity(){return useContext(RecordActivity);}

// The authenticated record body already knows the saved name. Report that value to
// its own retained sheet without another fetch or reading draft input fields.
export const RecordNameContext = createContext<((name: string | null) => void) | null>(null);

export function RecordName({ name }: { name: string }) {
  const report = useContext(RecordNameContext);
  useLayoutEffect(() => {
    if (!report) return;
    report(name);
    return () => report(null);
  }, [name, report]);
  return null;
}
