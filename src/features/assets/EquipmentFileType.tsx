"use client";
import { Field, Select } from "@/ui";
import { ASSET_ATTACHMENT_ROLE_LABEL, ASSET_DOCUMENT_ROLES, type AssetDocumentRole } from "./labels";

export function EquipmentFileType({ value, onChange, disabled, equipmentName, label }: {
  value: AssetDocumentRole;
  onChange: (value: AssetDocumentRole) => void;
  disabled?: boolean;
  equipmentName?: string;
  label?: string;
}) {
  return (
    <Field label={label ?? (equipmentName ? `File type for ${equipmentName}` : "File type")} hideLabel={Boolean(equipmentName)} className="w-40 max-w-full">
      {({ id }) => (
        <Select
          id={id}
          value={value}
          onValueChange={(role) => onChange(role as AssetDocumentRole)}
          options={ASSET_DOCUMENT_ROLES.map(role => ({ value: role, label: ASSET_ATTACHMENT_ROLE_LABEL[role] }))}
          selectSize="sm"
          disabled={disabled}
        />
      )}
    </Field>
  );
}
