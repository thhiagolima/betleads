// "Conferir colunas": after a phone list file is picked, the operator says
// which column is the phone and which is the name (optional) before the list
// is used. Opens already filled with the guess from the column titles/content.
import { useEffect, useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cleanListName } from "@/lib/campaign-external-list";
import {
  contactColumnLabel,
  extractContacts,
  type ContactColumnMapping,
  type ContactTable,
} from "@/lib/contact-list-table";
import { num } from "@/lib/format";

const NO_NAME = "none";
const PREVIEW_ROWS = 5;

export function ContactListMappingDialog({
  open,
  fileName,
  table,
  initialMapping,
  messageUsesName,
  nameFallback,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  fileName: string;
  table: ContactTable;
  initialMapping: ContactColumnMapping;
  /** The SMS text uses {primeiro_nome}/{nome}: show how the name will go out. */
  messageUsesName: boolean;
  nameFallback: string;
  onCancel: () => void;
  onConfirm: (mapping: ContactColumnMapping) => void;
}) {
  const ids = { header: useId(), phone: useId(), name: useId() };
  const [mapping, setMapping] = useState(initialMapping);
  useEffect(() => {
    if (open) setMapping(initialMapping);
  }, [open, initialMapping]);

  const parsed = useMemo(() => extractContacts(table, mapping), [table, mapping]);
  const withName = useMemo(
    () => parsed.contacts.filter((c) => cleanListName(c.name)).length,
    [parsed],
  );
  const columns = Array.from({ length: table.columnCount }, (_, col) => {
    const sample = table.rows
      .slice(mapping.hasHeader ? 1 : 0)
      .map((row) => row[col] ?? "")
      .find((cell) => cell !== "");
    return {
      value: String(col),
      label: contactColumnLabel(table, mapping.hasHeader, col),
      sample: sample ? sample.slice(0, 24) : null,
    };
  });
  const canConfirm = mapping.phone !== null && parsed.contacts.length > 0;

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onCancel() : undefined)}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Conferir colunas da lista</DialogTitle>
          <DialogDescription>
            Arquivo {fileName}. Diga qual coluna tem o telefone e qual tem o nome. O nome é
            opcional.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <Checkbox
              id={ids.header}
              checked={mapping.hasHeader}
              onCheckedChange={(checked) =>
                setMapping((m) => ({ ...m, hasHeader: checked === true }))
              }
            />
            <Label htmlFor={ids.header} className="font-normal">
              A primeira linha tem os títulos das colunas
            </Label>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={ids.phone}>Coluna do telefone</Label>
              <Select
                value={mapping.phone === null ? undefined : String(mapping.phone)}
                onValueChange={(value) =>
                  setMapping((m) => {
                    const phone = Number(value);
                    return { ...m, phone, name: m.name === phone ? null : m.name };
                  })
                }
              >
                <SelectTrigger id={ids.phone}>
                  <SelectValue placeholder="Escolha a coluna" />
                </SelectTrigger>
                <SelectContent>
                  {columns.map((col) => (
                    <SelectItem key={col.value} value={col.value}>
                      {col.label}
                      {col.sample ? ` (ex.: ${col.sample})` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={ids.name}>Coluna do nome</Label>
              <Select
                value={mapping.name === null ? NO_NAME : String(mapping.name)}
                onValueChange={(value) =>
                  setMapping((m) => ({ ...m, name: value === NO_NAME ? null : Number(value) }))
                }
              >
                <SelectTrigger id={ids.name}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_NAME}>A lista não tem nome</SelectItem>
                  {columns
                    .filter((col) => Number(col.value) !== mapping.phone)
                    .map((col) => (
                      <SelectItem key={col.value} value={col.value}>
                        {col.label}
                        {col.sample ? ` (ex.: ${col.sample})` : ""}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-meta text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Telefone</th>
                  <th className="px-3 py-2 font-medium">Nome no arquivo</th>
                  {messageUsesName ? <th className="px-3 py-2 font-medium">Vai no SMS</th> : null}
                </tr>
              </thead>
              <tbody>
                {parsed.contacts.slice(0, PREVIEW_ROWS).map((c) => {
                  const clean = cleanListName(c.name);
                  return (
                    <tr key={c.phone} className="border-t">
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">{c.phone}</td>
                      <td className="px-3 py-2 text-muted-foreground">{c.name ?? "—"}</td>
                      {messageUsesName ? (
                        <td className="px-3 py-2">
                          {clean ? clean.first : `nome do cadastro ou "${nameFallback}"`}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
                {parsed.contacts.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-3 py-4 text-center text-muted-foreground">
                      Nenhum telefone válido nesta coluna.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>

          <ul className="space-y-1 text-meta text-muted-foreground">
            <li>
              {num(parsed.contacts.length)} número(s) válido(s) para receber
              {mapping.name !== null ? `, ${num(withName)} com um nome que dá para usar` : ""}.
            </li>
            {mapping.name !== null && parsed.contacts.length > withName ? (
              <li>
                Sem nome válido no arquivo (vazio, com números, CPF ou login):{" "}
                {num(parsed.contacts.length - withName)}. Esses recebem o nome do cadastro, se forem
                jogadores da casa, ou o texto reserva.
              </li>
            ) : null}
            {parsed.invalidCount > 0 ? (
              <li>
                {num(parsed.invalidCount)} telefone(s) inválido(s) ficam de fora
                {parsed.invalid.length ? ` (ex.: ${parsed.invalid.slice(0, 3).join(", ")})` : ""}.
              </li>
            ) : null}
            {parsed.missingPhone > 0 ? (
              <li>{num(parsed.missingPhone)} linha(s) sem telefone ficam de fora.</li>
            ) : null}
            {parsed.duplicates > 0 ? (
              <li>{num(parsed.duplicates)} número(s) repetido(s) recebem uma única vez.</li>
            ) : null}
          </ul>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancelar
          </Button>
          <Button type="button" disabled={!canConfirm} onClick={() => onConfirm(mapping)}>
            Usar esta lista
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
