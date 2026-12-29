"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { buttonClasses } from "@/ui";

/** Fragments never reach the server. A bookmark can also open while Settings is mounted. */
export function DevicesLink() {
  const router = useRouter();
  useEffect(() => {
    function forwardBookmark() {
      if (location.pathname === "/settings/home-assistant" && location.hash === "#device-import") {
        router.replace("/home-assistant");
      }
    }
    forwardBookmark();
    window.addEventListener("hashchange", forwardBookmark);
    return () => window.removeEventListener("hashchange", forwardBookmark);
  }, [router]);

  return (
    <Link id="device-import" href="/home-assistant" prefetch={false}
      className={buttonClasses({ variant: "primary", size: "sm" })}>
      Devices
    </Link>
  );
}
