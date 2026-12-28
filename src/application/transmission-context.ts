import { AsyncLocalStorage } from 'node:async_hooks';
import type { ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import type { Invoice } from '../domain/dte/entities/invoice.entity.js';

export const clientResponse = new AsyncLocalStorage<ServerResponse>();

export function xmlHashes(invoice: Invoice) {
  const sha = (xml: string) => createHash('sha256').update(xml, 'latin1').digest('hex');
  return {
    signedDteXml: sha(invoice.signedDteXml!),
    envioDteXml: invoice.envioDteXml == null ? undefined : sha(invoice.envioDteXml),
    tedXml: invoice.tedXml == null ? undefined : sha(invoice.tedXml)
  };
}
