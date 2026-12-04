"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { SaveBar } from "@/components/office/content/SaveBar";
import { buttonClass } from "@/components/office/ui/Button";
import { Card } from "@/components/office/ui/Card";
import { Field, helpId } from "@/components/office/ui/Field";
import { Icon } from "@/components/office/ui/Icon";
import { apiPath } from "@/lib/http/api-path";
import { postOfficeForm } from "@/lib/http/office-client";
import type { ActionResult } from "@/lib/http/result";

// T-78 (BR-147, BR-148): the Files tab of a saved quote. The flight details are plain text for the driver copy, up
// to 2,000 characters. They save through POST /api/office/quotes/[id]/files, which checks the rates permission and
// the length again. The guest PDF and the driver copy open in a new tab and print to PDF. The guest PDF holds one
// total, and the driver copy holds no rupee amount.
export function FilesTab({ quoteId, code, flights, limit }: { quoteId: number; code: string; flights: string; limit: number }) {
  const router = useRouter();
  const [result, setResult] = useState<ActionResult | null>(null);
  const [text, setText] = useState(flights);
  const [pending, start] = useTransition();

  // A plain submit, not a form action, so a refused save keeps what was typed.
  const save = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    start(async () => {
      const saved = await postOfficeForm(`/api/office/quotes/${quoteId}/files`, form, "Saving flight details");
      setResult(saved);
      if (saved.ok) router.refresh();
    });
  };

  return (
    <div className="stack">
      <Card title="Download" description={`Two files for quote ${code}. Each opens in a new tab and prints to PDF.`}>
        <div className="stack">
          <p>
            <b>Guest PDF.</b> The guest&apos;s copy: the code, the place, the days, the party, and one total. It has no staff lines, no profit, and no name or phone.
          </p>
          <div className="row-tools">
            <a className={buttonClass()} href={`${apiPath(`/api/office/quotes/${quoteId}/guest`)}?print=1`} target="_blank" rel="noopener">
              <Icon name="file" />
              Download guest PDF
            </a>
          </div>
          <p>
            <b>Driver copy.</b> For the driver and the field team: the party, the vehicles, the flight details below, the hotels, the days with their stops, and the jeeps. It has no prices. The days and stops are from today&apos;s day plans.
          </p>
          <div className="row-tools">
            <a className={buttonClass()} href={`${apiPath(`/api/office/quotes/${quoteId}/driver`)}?print=1`} target="_blank" rel="noopener">
              <Icon name="file" />
              Download driver copy
            </a>
          </div>
        </div>
      </Card>

      <form className="stack" onSubmit={save} aria-busy={pending || undefined}>
        <fieldset className="form-lock" disabled={pending}>
          <Card title="Flight details" description="Plain text for the driver copy, such as the flight numbers and times. Up to 2,000 characters.">
            <Field id="files-flights" label="Flight details" optional help={`${text.length.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} characters. Leave it blank for none.`}>
              <textarea
                className="textarea"
                id="files-flights"
                name="flights"
                rows={7}
                value={text}
                onChange={(event) => setText(event.target.value)}
                autoComplete="off"
                aria-describedby={helpId("files-flights")}
              />
            </Field>
          </Card>
        </fieldset>
        <SaveBar label="Save flight details" pending={pending} result={result} hint="The driver copy shows the saved details." />
      </form>
    </div>
  );
}
