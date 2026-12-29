import { Button, Field, Input } from "@/ui";

export type SavedProduct = {
  manufacturer: string | null;
  modelName: string | null;
  productCode: string | null;
};

export const emptyReplacement = { manufacturer: "", modelName: "", productCode: "", serialNumber: "" };

export function replacementDetails(value: typeof emptyReplacement) {
  return {
    productDetails: "as_entered" as const,
    manufacturer: value.manufacturer.trim() || null,
    modelName: value.modelName.trim() || null,
    productCode: value.productCode.trim() || null,
    serialNumber: value.serialNumber.trim() || null,
  };
}

export function ReplacementProduct({ previous, value, onChange, limit }: {
  previous?: SavedProduct;
  value: typeof emptyReplacement;
  onChange: (value: typeof emptyReplacement) => void;
  limit: number;
}) {
  const product = {
    manufacturer: previous?.manufacturer ?? "",
    modelName: previous?.modelName ?? "",
    productCode: previous?.productCode ?? "",
  };
  const labels = Object.values(product).filter(Boolean);
  const same = value.manufacturer === product.manufacturer && value.modelName === product.modelName &&
    value.productCode === product.productCode;
  const empty = !value.manufacturer && !value.modelName && !value.productCode;
  return <>
    <div className="flex min-w-0 flex-wrap items-center gap-2 sm:col-span-2">
      {labels.length > 0 && labels.every(label => label.length <= limit) && (empty || same) && <>
        <Button type="button" className="min-h-11 md:min-h-9" size="sm" variant="secondary"
          onClick={() => onChange({ ...(same ? emptyReplacement : product), serialNumber: value.serialNumber })}>
          {same ? "Clear copied details" : product.modelName || product.productCode ? "Use same model" : "Use same manufacturer"}
        </Button>
        <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{labels.join(" · ")}</span>
      </>}
      <p className="basis-full text-xs text-ink-2">Blank product details stay unknown. Enter the new serial number separately.</p>
    </div>
    {([["manufacturer", "Manufacturer"], ["modelName", "Model"], ["productCode", "Product code"], ["serialNumber", "Serial number"]] as const)
      .map(([key, label]) => <Field key={key} label={label}>
        {({ id }) => <Input id={id} className={key === "serialNumber" ? "font-mono" : undefined}
          maxLength={limit} value={value[key]} onChange={event => onChange({ ...value, [key]: event.target.value })} />}
      </Field>)}
  </>;
}
