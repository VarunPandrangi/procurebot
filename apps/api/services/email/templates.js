// apps/api/services/email/templates.js
//
// Five templates, matching the task brief exactly: verify email,
// teammate invite, supplier negotiation invite, supplier code,
// negotiation concluded. Each returns `{ subject, html, text }` — plain,
// inline-styled HTML (no external stylesheet, no tracking pixel) plus a
// plain-text fallback, since inbound corporate mail scanners and plain-
// text clients both need something to read.
//
// The supplier-facing templates (supplierNegotiationInvite,
// supplierCode) are written to read as though they came from the buying
// company, not a software vendor — no ProcureBot branding, no marketing
// language, first person from the buyer's org. This is the specific
// requirement in the task brief, and it's why these two templates never
// mention the product name in the body.

function wrap(bodyHtml) {
  return `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#1a1a1a;line-height:1.5;max-width:560px;margin:0 auto;padding:24px;">${bodyHtml}</body></html>`;
}

function button(url, label) {
  return `<p style="margin:24px 0;"><a href="${url}" style="background:#111827;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;display:inline-block;">${label}</a></p>`;
}

export function verifyEmail({ verifyUrl }) {
  return {
    subject: 'Verify your email address',
    html: wrap(`
      <p>Confirm your email address to finish setting up your account.</p>
      ${button(verifyUrl, 'Verify email')}
      <p style="color:#6b7280;font-size:13px;">If you didn't create this account, you can ignore this email.</p>
    `),
    text: `Confirm your email address: ${verifyUrl}\n\nIf you didn't create this account, you can ignore this email.`,
  };
}

export function teammateInvite({ orgName, inviterEmail, role, acceptUrl }) {
  return {
    subject: `You've been invited to join ${orgName} on ProcureBot`,
    html: wrap(`
      <p>${inviterEmail} invited you to join <strong>${orgName}</strong> as ${role === 'admin' ? 'an admin' : 'a member'}.</p>
      ${button(acceptUrl, 'Accept invite')}
      <p style="color:#6b7280;font-size:13px;">This invite expires in 7 days.</p>
    `),
    text: `${inviterEmail} invited you to join ${orgName} as ${role}.\n\nAccept: ${acceptUrl}\n\nThis invite expires in 7 days.`,
  };
}

// Deliberately no ProcureBot branding anywhere in this one — see the
// file header. Reads as a message from the procurement team at orgName.
export function supplierNegotiationInvite({ orgName, itemName, accessUrl }) {
  return {
    subject: `${orgName}: request for quote — ${itemName}`,
    html: wrap(`
      <p>Hello,</p>
      <p>Thank you for your proposal on <strong>${itemName}</strong>. We'd like to continue the conversation and go over a few details.</p>
      ${button(accessUrl, 'View the discussion')}
      <p>We'll also send a verification code to this address to confirm access.</p>
      <p>Thanks,<br/>${orgName}</p>
    `),
    text: `Hello,\n\nThank you for your proposal on ${itemName}. We'd like to continue the conversation and go over a few details.\n\nView the discussion: ${accessUrl}\n\nWe'll also send a verification code to this address to confirm access.\n\nThanks,\n${orgName}`,
  };
}

export function supplierCode({ orgName, itemName, code }) {
  return {
    subject: `${orgName}: your verification code`,
    html: wrap(`
      <p>Hello,</p>
      <p>Here's the verification code to access the discussion on <strong>${itemName}</strong>:</p>
      <p style="font-size:28px;letter-spacing:4px;font-weight:600;margin:20px 0;">${code}</p>
      <p style="color:#6b7280;font-size:13px;">This code expires in 10 minutes.</p>
      <p>Thanks,<br/>${orgName}</p>
    `),
    text: `Your verification code for ${itemName}: ${code}\n\nThis code expires in 10 minutes.\n\nThanks,\n${orgName}`,
  };
}

export function negotiationConcluded({ itemName, supplierCompanyName, outcomeReason, summaryUrl }) {
  const outcomeLabel = {
    concluded: 'concluded',
    walked_away: 'ended — walked away',
    expired: 'expired',
    abandoned: 'closed',
  }[outcomeReason] || outcomeReason;

  return {
    subject: `Negotiation ${outcomeLabel}: ${itemName}`,
    html: wrap(`
      <p>Your negotiation with <strong>${supplierCompanyName}</strong> for <strong>${itemName}</strong> has ${outcomeLabel}.</p>
      ${summaryUrl ? button(summaryUrl, 'View summary') : ''}
    `),
    text: `Your negotiation with ${supplierCompanyName} for ${itemName} has ${outcomeLabel}.${summaryUrl ? `\n\nView summary: ${summaryUrl}` : ''}`,
  };
}
