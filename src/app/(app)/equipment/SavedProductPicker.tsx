"use client";

import { useState } from "react";
import { Button, Select } from "@/ui";
import type { SavedProduct } from "@/server/queries/assets/savedProducts";

type Product = Omit<SavedProduct, "examples">;
const empty = { manufacturer: "", modelName: "", productCode: "" };

function key(product: Product) {
  return JSON.stringify([product.manufacturer, product.modelName, product.productCode]);
}

function label(product: Product) {
  return [product.manufacturer, product.modelName, product.productCode].filter(Boolean).join(" · ");
}

/** A local fill shortcut. Never overwrite typed identifiers or copy a serial. */
export function SavedProductPicker({ products, draft, disabled, onChange, onEdit }: {
  products: readonly SavedProduct[];
  draft: Product;
  disabled: boolean;
  onChange: (product: Product) => void;
  onEdit: () => void;
}) {
  const [picked, setPicked] = useState("");
  const applied = picked === key(draft);
  if (!applied && (draft.manufacturer || draft.modelName || draft.productCode || !products.length)) return null;
  const options = products.map(product => ({
    value: key(product), label: label(product),
    hint: product.examples.length > 1 ? `${product.examples[0]} + ${product.examples.length - 1} more` : product.examples[0],
  }));
  return <div className="mt-4 space-y-1">
    <Select ariaLabel="Use a saved model" placeholder={applied ? label(draft) : "Use a saved model (optional)"}
      className="h-auto min-h-11 py-2 md:h-auto md:min-h-9 [&>span]:whitespace-normal [&>span]:[overflow-wrap:anywhere]"
      options={options} disabled={disabled || !options.length} value={applied ? picked : ""}
      onValueChange={value => {
        const product = products.find(item => key(item) === value);
        if (!product || disabled) return;
        const { manufacturer, modelName, productCode } = product;
        setPicked(value);
        onChange({ manufacturer, modelName, productCode });
      }} />
    {applied && <div className="flex flex-wrap items-center justify-end gap-x-2">
      <p role="status" className="sr-only">Model filled · {label(draft)}</p>
      <Button size="sm" type="button" className="min-h-11 md:min-h-8" disabled={disabled}
        onClick={onEdit}>Edit model</Button>
      <Button size="sm" type="button" variant="ghost" className="min-h-11 md:min-h-8" disabled={disabled}
        onClick={() => { setPicked(""); onChange(empty); }}>Undo</Button>
    </div>}
  </div>;
}
