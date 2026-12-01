type ProviderContactLinkProps = {
  kind: "phone" | "email";
  value: string;
  providerName?: string;
};

export function ProviderContactLink({ kind, value, providerName }: ProviderContactLinkProps) {
  const phone = kind === "phone";
  return (
    <a
      href={phone ? `tel:${value}` : `mailto:${value}`}
      aria-label={providerName ? `${phone ? "Call" : "Email"} ${providerName} at ${value}` : undefined}
      className="inline-block min-h-6 max-w-full break-all text-accent-text underline underline-offset-2"
    >
      {value}
    </a>
  );
}
