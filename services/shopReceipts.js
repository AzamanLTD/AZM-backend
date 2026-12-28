'use strict';
const { randomUUID } = require('node:crypto');
const { seal, read, checked, reject } = require('./externalPaymentStore');
const { normalizeAmount, parseAmountToPesewas, pesewasToAmountString } = require('./paymentRequestService');
const domain = require('./externalPaymentRecord');
const { putAccount } = require('./receivingAccount');
const { keepVersions } = require('./outsidePayments/accounts');

// Proof that came as text (services/outsidePayments/orders writes this sender).
const TEXT_ONLY = 'No picture: details only';
const EMPTY_PICTURE = Object.freeze({ mime:'image/png',
    bytes:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==' });

// What was found out about the name is for the owner and Azaman, not for buyers.
const shown = ({ check, ...method }) => method;

function requireThat(ok, status = 403) {
    if (!ok) reject(status, 'SHOP_PAYMENT_REFUSED', status === 409
        ? 'The order or receiving account changed. Refresh before continuing.'
        : 'This payment action is unavailable.');
}

async function log(tx, actor, action, { business, outlet = null, orderId = null,
    employee = null, revision = null, amount = null, reason = null }) {
    await tx.$executeRaw`INSERT INTO "ShopPaymentActivity"
        (actor,action,business,outlet,"orderId",employee,revision,amount,reason)
        VALUES (${actor}::int,${action},${business},${outlet},${orderId},${employee},${revision},${amount}::numeric,${reason})`;
}

async function shopRow(tx, business) {
    const [row] = await tx.$queryRaw`SELECT "userId","isTesting" FROM "BusinessProfile" WHERE id=${business} FOR UPDATE`;
    requireThat(row);
    return row;
}
const ownerOf = async (tx, business) => (await shopRow(tx,business)).userId;

async function configure(tx, actor, business, input) {
    requireThat(await ownerOf(tx,business) === actor);
    if (input.method) {
        // The older form: the name was typed, so Azaman always checks it.
        const revision = await putAccount(tx,{ business,owner:actor,live:false,
            details:{ ...input.method,check:{ match:'TYPED',name:null,at:new Date().toISOString() } } });
        await log(tx,actor,'OWNER_AUTHORISED',{ business,revision,reason:'TYPED' });
        return { approved:false, revision };
    }
    const { employee, outlet, grant } = input;
    if (grant) {
        const [job] = await tx.$queryRaw`SELECT e."userId" FROM "BusinessEmployee" e
            JOIN "BusinessLocation" l ON l."businessProfileId"=e."businessProfileId"
            WHERE e.id=${employee} AND e."businessProfileId"=${business} AND e.status='ACTIVE'
            AND l.id=${outlet} AND l."isActive" FOR SHARE`;
        requireThat(job);
        await tx.$executeRaw`INSERT INTO "ShopReceiptGrant"(employee,outlet,owner,holder)
            VALUES (${employee},${outlet},${actor}::int,${job.userId}::int)
            ON CONFLICT (outlet,employee) DO UPDATE SET owner=excluded.owner, holder=excluded.holder`;
    } else {
        await tx.$executeRaw`DELETE FROM "ShopReceiptGrant" g USING "BusinessLocation" l
            WHERE l.id=g.outlet AND l."businessProfileId"=${business} AND g.employee=${employee} AND g.outlet=${outlet}`;
    }
    await log(tx,actor,grant ? 'GRANTED':'REVOKED',{business,employee,outlet});
    return {};
}

async function approve(tx,actor,business,revision,approved) {
    const owner = await ownerOf(tx,business);
    requireThat(actor !== owner);
    // New details that wait beside an approved account take its place when they
    // are approved, and are dropped when they are not: the account in use stays.
    await keepVersions(tx,business);
    const count = await tx.$executeRaw`UPDATE "ShopReceivingAccount" SET
            approved=CASE WHEN "pendingRevision"=${revision} THEN approved OR ${approved}::boolean ELSE ${approved}::boolean END,
            revision=CASE WHEN "pendingRevision"=${revision} AND ${approved}::boolean THEN "pendingRevision" ELSE revision END,
            details=CASE WHEN "pendingRevision"=${revision} AND ${approved}::boolean THEN "pendingDetails" ELSE details END,
            "pendingDetails"=CASE WHEN "pendingRevision"=${revision} THEN NULL ELSE "pendingDetails" END,
            "pendingAt"=CASE WHEN "pendingRevision"=${revision} THEN NULL ELSE "pendingAt" END,
            "pendingRevision"=CASE WHEN "pendingRevision"=${revision} THEN NULL ELSE "pendingRevision" END
        WHERE business=${business} AND owner=${owner}::int AND (revision=${revision} OR "pendingRevision"=${revision})`;
    requireThat(count === 1,409);
    // Bind only orders that have never shown any instructions.
    if (approved) await tx.$executeRaw`UPDATE "ShopReceipt" SET revision=${revision},updated=NOW()
        WHERE business=${business} AND owner=${owner}::int AND revision IS NULL AND version=1`;
    await log(tx,actor,approved ? 'APPROVED':'REVOKED_ACCOUNT',{business,revision});
    return {};
}

function publicQuote(q) {
    const { version, original, total, outlet, status, expiresAt } = q;
    const discount = pesewasToAmountString(parseAmountToPesewas(original) - parseAmountToPesewas(total));
    return { version, original, total, discount, outlet, status, expiresAt };
}

// Read after the order lock, so simultaneous sends and responses cannot both
// decide against an earlier version. Only the decision fields can change.
async function latestQuote(tx, orderId) {
    const [quote] = await tx.$queryRaw`SELECT version,owner,buyer,outlet,original::text,total::text,"expiresAt",
        COALESCE(decision,CASE WHEN "expiresAt"<=clock_timestamp() THEN 'EXPIRED' ELSE 'SENT' END) AS status
        FROM "ShopOrderQuote" WHERE "orderId"=${orderId} ORDER BY version DESC LIMIT 1`;
    return quote;
}

async function payment(tx, actor, orderId, op, input = {}, file) {
    const [order] = await tx.$queryRaw`SELECT "businessProfileId" AS business,"customerId" AS buyer,
        "orderRef",title,"amountGhs"::text AS amount,status::text AS status,"productId","shopAcceptedAt" FROM "BusinessOrder"
        WHERE id=${orderId} AND currency='GHS' AND "paymentMode"='DIRECT' AND "escrowId" IS NULL
        AND "customerId" IS NOT NULL AND "amountGhs">0 FOR UPDATE`;
    requireThat(order,404);
    const { business,buyer,amount } = order;
    const { userId:owner, isTesting } = await shopRow(tx,business);
    requireThat(buyer !== owner);
    // A testing business is never paid: a receiving account approved before it
    // was marked is not shown to anyone (middleware/testingBusinessMoney
    // refuses the rest).
    const [account] = isTesting ? [] : await tx.$queryRaw`SELECT * FROM "ShopReceivingAccount"
        WHERE business=${business} AND owner=${owner}::int AND approved`;
    const [row] = await tx.$queryRaw`SELECT "orderId",business,buyer,owner,outlet,revision,
        amount::text,version,payload,created,updated FROM "ShopReceipt" WHERE "orderId"=${orderId}`;
    if (row) requireThat(row.business===business && row.buyer===buyer && row.owner===owner && row.amount===amount,409);
    const open = order.status === 'AWAITING_PAYMENT';
    const quote = !row && open && (actor===owner || actor===buyer) ? await latestQuote(tx,orderId) : null;
    if (quote) requireThat(quote.owner===owner && quote.buyer===buyer && quote.original===amount,409);
    if (op === 'accept' || op === 'quote' || op === 'decision') {
        const deciding = op==='decision';
        requireThat(actor===(deciding ? buyer : owner));
        requireThat(open && !row,409);
        // A customer may already be paying the accepted amount.
        if (op==='quote') requireThat(!order.shopAcceptedAt,409);
        if (deciding) {
            requireThat(quote?.status==='SENT' && quote.version===input.version,409);
            requireThat(['ACCEPTED','DECLINED'].includes(input.decision),400);
            const changed=await tx.$executeRaw`UPDATE "ShopOrderQuote"
                SET decision=${input.decision},"decidedAt"=clock_timestamp()
                WHERE "orderId"=${orderId} AND version=${input.version}::int
                AND decision IS NULL AND "expiresAt">clock_timestamp()`;
            requireThat(changed===1,409);
            await log(tx,actor,'QUOTE_'+input.decision,{business,outlet:quote.outlet,orderId,
                amount:quote.total,revision:String(input.version)});
            if (input.decision==='DECLINED') return {decision:input.decision,version:input.version};
        } else {
            requireThat(checked(()=>normalizeAmount(input.amount))===amount,409);
            requireThat(op==='quote' ? input.version===(quote?.version ?? 0) && quote?.status!=='ACCEPTED' : !quote,409);
        }
        const outlet=deciding ? quote.outlet : input.outlet;
        const [location] = await tx.$queryRaw`SELECT id FROM "BusinessLocation"
            WHERE id=${outlet} AND "businessProfileId"=${business} AND "isActive"
            AND NOT EXISTS (SELECT 1 FROM "BusinessProduct" p WHERE
              (p.id=${order.productId} OR p.id IN (SELECT "productId" FROM "BusinessOrderItem" WHERE "orderId"=${orderId}))
              AND (p."businessProfileId"<>${business} OR (p."locationId" IS NOT NULL AND p."locationId"<>${outlet}))) FOR SHARE`;
        requireThat(location);
        if (op==='quote') {
            const total=checked(()=>normalizeAmount(input.total));
            requireThat(parseAmountToPesewas(total)<parseAmountToPesewas(amount),400);
            const version=input.version+1;
            if (quote?.status==='SENT' || quote?.status==='EXPIRED') {
                const changed=await tx.$executeRaw`UPDATE "ShopOrderQuote" SET decision='SUPERSEDED',"decidedAt"=clock_timestamp()
                    WHERE "orderId"=${orderId} AND version=${input.version}::int AND decision IS NULL`;
                requireThat(changed===1,409);
            }
            await tx.$executeRaw`INSERT INTO "ShopOrderQuote" ("orderId",version,owner,buyer,outlet,original,total,"expiresAt")
                VALUES (${orderId},${version}::int,${owner}::int,${buyer}::int,${outlet},${amount}::numeric,${total}::numeric,
                clock_timestamp()+INTERVAL '24 hours')`;
            await log(tx,actor,'QUOTE_SENT',{business,outlet,orderId,amount:total,revision:String(version)});
            return {version,setupRequired:!account,quoteRecipient:buyer};
        }
        const payable=deciding ? quote.total : amount;
        if (deciding) {
            const changed=await tx.$executeRaw`UPDATE "BusinessOrder" SET "amountGhs"=${payable}::numeric
                WHERE id=${orderId} AND status='AWAITING_PAYMENT' AND "amountGhs"=${amount}::numeric`;
            requireThat(changed===1,409);
        }
        const revision=account?.revision ?? null;
        await tx.$executeRaw`INSERT INTO "ShopReceipt" ("orderId",business,buyer,owner,outlet,amount,revision)
            VALUES (${orderId},${business},${buyer}::int,${owner}::int,${outlet},${payable}::numeric,${revision})`;
        if (deciding) return {decision:input.decision,version:input.version,setupRequired:!account};
        await log(tx,actor,'ACCEPTED',{business,outlet,orderId,amount,revision});
        return { setupRequired: !account };
    }
    let employee = null;
    if (actor!==owner && actor!==buyer) {
        requireThat(row);
        const [job] = await tx.$queryRaw`SELECT e.id FROM "ShopReceiptGrant" g
            JOIN "BusinessEmployee" e ON e.id=g.employee AND e."userId"=g.holder
            JOIN "BusinessLocation" l ON l.id=g.outlet AND l."businessProfileId"=e."businessProfileId"
            WHERE g.outlet=${row.outlet} AND g.holder=${actor}::int AND g.owner=${owner}::int
            AND e."businessProfileId"=${business} AND e.status='ACTIVE' AND l."isActive" FOR SHARE`;
        requireThat(job);
        employee=job.id;
    }
    if (!row) {
        requireThat(op==='read' && open,409);
        if (quote) return {waiting:true,orderRef:order.orderRef,title:order.title,quote:publicQuote(quote)};
        return { waiting:true, orderRef:order.orderRef };
    }
    const active = account && row.revision === account.revision;
    const record = row.payload ? read(row.payload) : null;
    if (op==='read') {
        if (!record && (!open || !active)) {
            if (open && actor===buyer) {
                const accepted=await latestQuote(tx,orderId);
                if (accepted?.status==='ACCEPTED' && accepted.owner===owner && accepted.buyer===buyer && accepted.total===amount) {
                    return {waiting:true,orderRef:order.orderRef,title:order.title,quote:publicQuote(accepted)};
                }
            }
            return { waiting:true, orderRef:order.orderRef };
        }
        const proof = record?.proof;
        return { record: { id:orderId, kind:'SHOP', amount, description:order.orderRef,
            role:actor===buyer ? 'PAYER':'RECIPIENT', version:row.version,
            createdAt:row.created, updatedAt:row.updated,
            status:record?.status ?? 'AWAITING_PROOF', received:record?.received,
            dispute:record?.dispute, proof:proof && {sender:proof.sender,reference:proof.reference,
                paidAt:proof.paidAt,amount:proof.amount},
            ...(actor===buyer && active && open && !record ? {destination:shown(read(account.details)), revision:row.revision} : {})
        }};
    }
    if (op==='image') {
        requireThat(record?.proof,404);
        const [entry]=await tx.$queryRaw`SELECT image FROM "ShopReceipt" WHERE "orderId"=${orderId}`;
        // Details without a picture: older pages always load one, so they get an empty one.
        if (!entry.image && record.proof.sender===TEXT_ONLY) return EMPTY_PICTURE;
        requireThat(entry.image,404);
        return read(entry.image);
    }
    let next;
    if (op==='proof') {
        requireThat(actor===buyer);
        requireThat(open && active && !record && row.version===1 && input.revision===row.revision,409);
        const payer=String(buyer);
        const start=domain.begin({id:orderId,payer,recipient:String(owner),amount,description:order.orderRef,
            destination:{owner:String(owner),active:true,versionId:row.revision}},payer);
        next=checked(()=>domain.report(start,payer,1,input,{id:randomUUID(),owner:payer,recordId:orderId,ready:true}));
        const image=seal({mime:file.mimetype,bytes:file.buffer.toString('base64')});
        await tx.$executeRaw`UPDATE "ShopReceipt" SET image=${image},payload=${seal(next)},version=2,updated=NOW()
            WHERE "orderId"=${orderId}`;
    } else {
        requireThat(op==='review' && actor!==buyer);
        requireThat(record && row.version===2,409);
        requireThat(input.type!=='CONFIRM' || input.checkedExternally===true,400);
        next=checked(()=>domain.review(record,String(owner),2,input));
        next.reviewedBy=String(actor);
        await tx.$executeRaw`UPDATE "ShopReceipt" SET payload=${seal(next)},version=3,updated=NOW()
            WHERE "orderId"=${orderId}`;
    }
    await log(tx,actor,next.status,{...row,employee,amount:next.received ?? next.dispute?.received ??
        (op==='proof' ? next.proof.amount : null),reason:next.dispute?.reason ?? null});
    return payment(tx,actor,orderId,'read');
}

// Who hears about a committed step: the reviewers when a receipt arrives, the
// buyer when a reviewer decides. Reviewers need the same live grant as payment().
async function audience(db, orderId, status) {
    const [row] = await db.$queryRaw`SELECT business,outlet,buyer,owner FROM "ShopReceipt" WHERE "orderId"=${orderId}`;
    if (!row) return { owner:null, reviewers:[], buyer:null };
    if (status !== 'AWAITING_RECIPIENT') return { owner:null, reviewers:[], buyer:row.buyer };
    const grants = await db.$queryRaw`SELECT DISTINCT g.holder FROM "ShopReceiptGrant" g
        JOIN "BusinessEmployee" e ON e.id=g.employee AND e."userId"=g.holder
        JOIN "BusinessLocation" l ON l.id=g.outlet AND l."businessProfileId"=e."businessProfileId"
        WHERE g.outlet=${row.outlet} AND g.owner=${row.owner}::int AND e."businessProfileId"=${row.business}
        AND e.status='ACTIVE' AND l."isActive"`;
    return { owner:row.owner, buyer:null,
        reviewers:grants.map(g=>g.holder).filter(id=>id!==row.owner && id!==row.buyer) };
}

// Only the buyer's own submitted payments belong in personal history. The
// business review queue and evidence still require their separate checks.
async function buyerRecords(tx, actor, cursor = null) {
    const rows = await tx.$queryRaw`SELECT r."orderId" AS id, o."orderRef", b."businessName",
        r.amount::text AS amount, r.version, r.created, r.updated, r.payload
        FROM "ShopReceipt" r JOIN "BusinessOrder" o ON o.id=r."orderId"
        JOIN "BusinessProfile" b ON b.id=r.business AND o."businessProfileId"=b.id
        WHERE r.buyer=${actor}::int AND o."customerId"=${actor}::int
        AND o.currency='GHS' AND o."paymentMode"='DIRECT' AND o."escrowId" IS NULL
        AND o."amountGhs"=r.amount AND r.owner=b."userId" AND r.buyer<>r.owner
        AND r.version>=2 AND r.payload IS NOT NULL
        AND (${cursor}::text IS NULL OR (r.created,r."orderId") < (
            SELECT c.created,c."orderId" FROM "ShopReceipt" c
            WHERE c."orderId"=${cursor}::text AND c.buyer=${actor}::int))
        ORDER BY r.created DESC, r."orderId" DESC LIMIT 31`;
    return {
        records: rows.slice(0, 30).map(row => ({
            id: row.id, kind: 'SHOP', role: 'PAYER', amount: row.amount, description: row.orderRef,
            otherName: row.businessName, version: row.version, status: read(row.payload).status,
            createdAt: row.created, updatedAt: row.updated,
        })),
        nextCursor: rows.length > 30 ? rows[29].id : null,
    };
}

async function inbox(tx,actor,business,page=0) {
    const owner=await ownerOf(tx,business);
    const mine=actor===owner;
    const orders=await tx.$queryRaw`SELECT o.id,o."orderRef",o.title,o."amountGhs"::text amount,r.outlet,
        (SELECT json_build_object('version',q.version,'original',q.original::text,'total',q.total::text,
            'discount',(q.original-q.total)::text,'outlet',q.outlet,'expiresAt',q."expiresAt",
            'status',COALESCE(q.decision,CASE WHEN q."expiresAt"<=clock_timestamp() THEN 'EXPIRED' ELSE 'SENT' END))
            FROM "ShopOrderQuote" q WHERE q."orderId"=o.id ORDER BY q.version DESC LIMIT 1) AS quote,
        r.version,r.updated, r.revision IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM "ShopReceivingAccount" a WHERE a.business=${business} AND a.revision=r.revision AND a.approved) AS paused
        FROM "BusinessOrder" o LEFT JOIN "ShopReceipt" r ON r."orderId"=o.id
        WHERE o."businessProfileId"=${business} AND o."customerId" IS NOT NULL AND o."customerId"<>${actor}::int
        AND o.currency='GHS' AND o."paymentMode"='DIRECT' AND o."escrowId" IS NULL
        AND (o.status='AWAITING_PAYMENT' OR r.version>=2)
        AND (${mine} OR EXISTS (SELECT 1 FROM "ShopReceiptGrant" g JOIN "BusinessEmployee" e ON e.id=g.employee
            JOIN "BusinessLocation" l ON l.id=g.outlet AND l."businessProfileId"=e."businessProfileId"
            WHERE e."businessProfileId"=${business} AND g.outlet=r.outlet AND l."isActive"
            AND e.status='ACTIVE' AND e."userId"=g.holder AND g.holder=${actor}::int AND g.owner=${owner}::int))
        ORDER BY (r.version=2) DESC NULLS LAST, o."createdAt" DESC,o.id LIMIT 101 OFFSET ${page*100}::int`;
    const more=orders.length>100;
    if(more) orders.pop();
    if(!mine) return {orders,more,owner:false};
    const [held]=await tx.$queryRaw`SELECT approved,details,"pendingDetails","pendingAt" FROM "ShopReceivingAccount"
        WHERE business=${business} AND owner=${actor}::int`;
    const mineTo=details=>{ const { check,...method }=read(details); return { ...method,match:check?.match ?? null }; };
    const account=held && { approved:held.approved, details:mineTo(held.details),
        waiting:held.pendingDetails ? { details:mineTo(held.pendingDetails), since:held.pendingAt } : null };
    const outlets=await tx.$queryRaw`SELECT id,label FROM "BusinessLocation" WHERE "businessProfileId"=${business} AND "isActive"`;
    const employees=await tx.$queryRaw`SELECT e.id,u.username FROM "BusinessEmployee" e JOIN "User" u ON u.id=e."userId"
        WHERE e."businessProfileId"=${business} AND e.status='ACTIVE'`;
    const grants=await tx.$queryRaw`SELECT g.outlet,g.employee FROM "ShopReceiptGrant" g JOIN "BusinessLocation" l ON l.id=g.outlet
        WHERE l."businessProfileId"=${business} AND g.owner=${actor}::int`;
    return {orders,more,owner:true,account:account??null,outlets,employees,grants};
}

async function queue(tx,page=0) {
    const rows=await tx.$queryRaw`SELECT a.business,a.revision,a.details,a.approved,a."pendingRevision",a."pendingDetails",a."pendingAt",
        b."businessName",b."bizId"
        FROM "ShopReceivingAccount" a JOIN "BusinessProfile" b ON b.id=a.business AND b."userId"=a.owner
        ORDER BY (a.approved AND a."pendingRevision" IS NULL),a.business LIMIT 101 OFFSET ${page*100}::int`;
    const row=(at,sealed,more)=>{ const { check,...method }=read(sealed); return { ...at,...more,method,check:check ?? null }; };
    return { more:rows.length>100, accounts:rows.slice(0,100).flatMap(({ details,revision,approved,pendingRevision,pendingDetails,pendingAt,...at })=>[
        // First what waits, with the account it would take the place of.
        ...(pendingRevision ? [row(at,pendingDetails,{ revision:pendingRevision,approved:false,since:pendingAt,replaces:shown(read(details)) })] : []),
        row(at,details,{ revision,approved }),
    ]) };
}
/** How many accounts of `queue` wait for an answer. An account kept before
 * changes were dated has no age. */
async function waiting(db) {
    const [row]=await db.$queryRaw`SELECT COUNT(*)::int AS count,MIN(a."pendingAt") AS "oldestAt"
        FROM "ShopReceivingAccount" a JOIN "BusinessProfile" b ON b.id=a.business AND b."userId"=a.owner
        WHERE NOT a.approved OR a."pendingRevision" IS NOT NULL`;
    return row;
}
module.exports={buyerRecords,configure,approve,payment,audience,inbox,queue,waiting};
