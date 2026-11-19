// Receipt blob interface. A receipt is a data URL stored on the expense record
// (receiptData/receiptType/receiptW/receiptH); every reader and writer goes
// through here.
//
// With Drive sync (Phase 7, feature 6) an expense that arrived from another
// device may carry only `receiptRef` (the sha256 of the data URL) and no
// receiptData: its bytes live in a Drive blob and, once downloaded, in this
// device's local-only blob cache. hasReceipt() is true for such an expense;
// getReceipt() resolves it synchronously from the cache (null while the bytes
// are not here yet), and ensureReceipt() downloads them on demand. Without a
// receipt source (sync never wired) records never have a receiptRef, so
// everything behaves exactly as before.
import { COLLECTIONS } from './schema.js';

export var ACCEPTED_RECEIPT_TYPES={'image/jpeg':true,'image/png':true};
/** Reads an image file, downscales it, and resolves {dataUrl,type,width,height} — keeps stored receipts small. */
export function fileToCompressedDataUrl(file){
  return new Promise(function(resolve,reject){
    if(!ACCEPTED_RECEIPT_TYPES[file.type]){ reject(new Error('Please choose a JPEG or PNG image.')); return; }
    var reader=new FileReader();
    reader.onerror=function(){ reject(new Error('Could not read the file.')); };
    reader.onload=function(){
      var img=new Image();
      img.onerror=function(){ reject(new Error('Could not decode the image.')); };
      img.onload=function(){
        var maxDim=1400;
        var scale=Math.min(1, maxDim/Math.max(img.naturalWidth,img.naturalHeight));
        var w=Math.max(1,Math.round(img.naturalWidth*scale)), h=Math.max(1,Math.round(img.naturalHeight*scale));
        var canvas=document.createElement('canvas'); canvas.width=w; canvas.height=h;
        var ctx=canvas.getContext('2d'); ctx.drawImage(img,0,0,w,h);
        var outType = file.type==='image/png' ? 'image/png' : 'image/jpeg';
        var dataUrl = outType==='image/jpeg' ? canvas.toDataURL(outType,0.78) : canvas.toDataURL(outType);
        resolve({ dataUrl:dataUrl, type:outType, width:w, height:h });
      };
      img.src=reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/* ---------------- receipt source (Drive blobs, sync feature 6) ---------------- */
// source: { get(sha) -> {dataUrl,type}|null (synchronous, the local cache),
//           fetch(sha) -> Promise<{dataUrl,type}|null> (download; may reject) }
var source=null;
var inflight={};   // ref -> Promise
var unavailable={}; // ref -> true after a failed download (until the next attempt)

/** Installs where receiptRefs are resolved (the sync engine's receiptSource(), or a cache-only source). null removes it. */
export function setReceiptSource(src){ source=src||null; inflight={}; unavailable={}; }

/** The expense's receiptRef (a sha256 hex string), or null. */
export function receiptRefOf(expense){
  var r=expense && expense.receiptRef;
  return typeof r==='string' && /^[0-9a-f]{64}$/.test(r) ? r : null;
}

/** True when the expense has a stored receipt (inline bytes, or a Drive blob reference). */
export function hasReceipt(expense){ return !!expense.receiptData || !!receiptRefOf(expense); }

/**
 * The stored receipt as {dataUrl,type,width,height} (raw values, no defaults),
 * or null. For a reference-only expense the bytes come from the local blob
 * cache; null while they have not been downloaded (see ensureReceipt).
 */
export function getReceipt(expense){
  if(expense.receiptData) return { dataUrl:expense.receiptData, type:expense.receiptType, width:expense.receiptW, height:expense.receiptH };
  var ref=receiptRefOf(expense);
  if(!ref || !source || !source.get) return null;
  var b=source.get(ref);
  if(!b || !b.dataUrl) return null;
  return { dataUrl:b.dataUrl, type:expense.receiptType||b.type, width:expense.receiptW, height:expense.receiptH };
}

/**
 * Resolves the receipt like getReceipt, downloading a reference-only receipt
 * first when needed. Resolves null when there is no receipt or its bytes
 * cannot be had right now (offline, not on Drive); never rejects.
 */
export function ensureReceipt(expense){
  var now=getReceipt(expense);
  if(now || !hasReceipt(expense)) return Promise.resolve(now);
  return ensureBlob(receiptRefOf(expense)).then(function(){ return getReceipt(expense); });
}

function cachedBlob(sha){
  var b=source && source.get ? source.get(sha) : null;
  return b && b.dataUrl ? b : null;
}

/**
 * The bytes of blob <sha> ({ dataUrl, type }) from the local cache, downloading
 * them first when needed (one download per sha at a time). Resolves null when
 * they cannot be had right now; never rejects.
 */
export function ensureBlob(sha){
  var hit=cachedBlob(sha);
  if(hit) return Promise.resolve(hit);
  if(!source || !source.fetch){ unavailable[sha]=true; return Promise.resolve(null); }
  if(!inflight[sha]){
    delete unavailable[sha];
    var p=Promise.resolve().then(function(){ return source.fetch(sha); }).then(function(b){ return !!(b && b.dataUrl); }, function(){ return false; });
    inflight[sha]=p.then(function(ok){ delete inflight[sha]; if(!ok) unavailable[sha]=true; return ok; });
  }
  return inflight[sha].then(function(){ return cachedBlob(sha); });
}

function isRef(s){ return typeof s==='string' && /^[0-9a-f]{64}$/.test(s); }

/**
 * Invoice records (sync feature 6): a receipts[] entry is { title, dataUrl,
 * type, width, height } when the invoice was generated on this device, or
 * { title, ref, type, width, height } when it arrived from Drive. True when
 * some entry has only a ref and its bytes are not in the local cache.
 */
export function invoiceReceiptsMissing(invoice){
  return ((invoice && invoice.receipts) || []).some(function(r){ return r && !r.dataUrl && isRef(r.ref) && !cachedBlob(r.ref); });
}

/**
 * A copy of the invoice whose receipts[] all carry a dataUrl (downloading
 * ref-only ones), ready for buildPdfDoc. Resolves null when any receipt's bytes
 * cannot be had right now (the caller must not produce a PDF missing pages).
 * The invoice itself is not changed. Never rejects.
 */
export function ensureInvoiceReceipts(invoice){
  var list=(invoice && invoice.receipts) || [];
  return Promise.all(list.map(function(r){
    if(!r || r.dataUrl || !isRef(r.ref)) return Promise.resolve(r);
    return ensureBlob(r.ref).then(function(b){
      if(!b) return null;
      var out=Object.assign({}, r, { dataUrl:b.dataUrl, type:r.type||b.type });
      delete out.ref;
      return out;
    });
  })).then(function(receipts){
    if(receipts.some(function(r, i){ return list[i] && r===null; })) return null;
    return Object.assign({}, invoice, { receipts:receipts });
  });
}

/** 'none' | 'ready' | 'loading' | 'unavailable' — what the UI shows for the expense's receipt. */
export function receiptState(expense){
  if(!hasReceipt(expense)) return 'none';
  if(getReceipt(expense)) return 'ready';
  var ref=receiptRefOf(expense);
  if(inflight[ref]) return 'loading';
  return unavailable[ref] ? 'unavailable' : 'loading';
}

/** The expense fields that store a receipt. */
export function receiptFields(receipt){
  return { receiptData:receipt.dataUrl, receiptType:receipt.type, receiptW:receipt.width, receiptH:receipt.height };
}

/** The expense fields that clear a stored receipt. */
export function clearedReceiptFields(){
  return { receiptData:null, receiptType:null, receiptW:null, receiptH:null };
}

/**
 * receiptFields / clearedReceiptFields for an update of `expense`: when the
 * expense carries a Drive receiptRef it is cleared too (the new inline bytes,
 * or nothing, are now the receipt). Identical to the plain helpers otherwise.
 */
export function receiptUpdateFields(expense, receipt){
  var f=receipt ? receiptFields(receipt) : clearedReceiptFields();
  if(expense && expense.receiptRef!=null) f.receiptRef=null;
  return f;
}

/** Receipt access by expense id, backed by the given store. */
export function createReceipts(store){
  function current(expenseId){
    return store.collection(COLLECTIONS.expenses).doc(expenseId).get().then(function(s){ return s.exists ? s.data() : null; });
  }
  return {
    has: hasReceipt,
    get: getReceipt,
    ensure: ensureReceipt,
    put: function(expenseId, receipt){ return current(expenseId).then(function(x){ return store.collection(COLLECTIONS.expenses).doc(expenseId).update(receiptUpdateFields(x, receipt)); }); },
    remove: function(expenseId){ return current(expenseId).then(function(x){ return store.collection(COLLECTIONS.expenses).doc(expenseId).update(receiptUpdateFields(x, null)); }); }
  };
}
