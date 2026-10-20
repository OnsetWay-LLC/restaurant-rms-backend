/*
 * Pending_Changes C — one branded English layout for every email.
 * Colors are taken from the Onset Way logo (copper on warm white).
 * The logo is attached inline (cid:LOGO_CID) so it shows without
 * loading remote images.
 */
export const LOGO_CID = 'onset-way-logo';

const COLORS = {
  page: '#F4EEE8',
  card: '#FFFFFF',
  header: '#FDF9F6',
  copper: '#A0521A',
  copperLight: '#F3E6DA',
  text: '#3B2A1E',
  muted: '#8A7A6E',
  border: '#EADDD1',
};

export interface MailLayoutInput {
  restaurantName: string;
  title: string;
  intro: string;
  /*
   * A big code (verification) or a button (links) — one of them.
   */
  code?: string;
  button?: { label: string; url: string };
  note: string;
  footerNote?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderMailLayout(
  input: MailLayoutInput,
  hasLogo: boolean,
): string {
  const restaurant = escapeHtml(input.restaurantName);
  const year = new Date().getFullYear();

  const logo = hasLogo
    ? `<img src="cid:${LOGO_CID}" width="180" alt="Onset Way" style="display:block;margin:0 auto;border:0;max-width:180px;height:auto;" />`
    : `<div style="font-size:22px;font-weight:bold;color:${COLORS.copper};letter-spacing:2px;">ONSET WAY</div>`;

  const code = input.code
    ? `<div style="margin:28px 0;text-align:center;">
         <span style="display:inline-block;padding:14px 26px;background:${COLORS.copperLight};border:1px solid ${COLORS.border};border-radius:10px;font-family:'Courier New',monospace;font-size:32px;font-weight:bold;letter-spacing:10px;color:${COLORS.copper};">${escapeHtml(input.code)}</span>
       </div>`
    : '';

  const button = input.button
    ? `<div style="margin:28px 0;text-align:center;">
         <a href="${escapeHtml(input.button.url)}" style="display:inline-block;padding:13px 28px;background:${COLORS.copper};color:#FFFFFF;text-decoration:none;border-radius:8px;font-weight:bold;font-size:15px;">${escapeHtml(input.button.label)}</a>
       </div>
       <p style="margin:0 0 16px;font-size:12px;line-height:18px;color:${COLORS.muted};word-break:break-all;">
         If the button does not work, copy this link into your browser:<br />
         <a href="${escapeHtml(input.button.url)}" style="color:${COLORS.copper};">${escapeHtml(input.button.url)}</a>
       </p>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(input.title)}</title>
</head>
<body style="margin:0;padding:0;background:${COLORS.page};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.page};padding:32px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:${COLORS.card};border:1px solid ${COLORS.border};border-radius:14px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">
        <tr>
          <td align="center" style="background:${COLORS.header};padding:28px 24px 20px;border-bottom:3px solid ${COLORS.copper};">
            ${logo}
            <div style="margin-top:10px;font-size:14px;color:${COLORS.muted};">${restaurant}</div>
          </td>
        </tr>
        <tr>
          <td style="padding:32px 32px 8px;color:${COLORS.text};">
            <h1 style="margin:0 0 16px;font-size:22px;line-height:28px;color:${COLORS.text};">${escapeHtml(input.title)}</h1>
            <p style="margin:0;font-size:15px;line-height:23px;">${escapeHtml(input.intro)}</p>
            ${code}
            ${button}
            <p style="margin:0 0 24px;font-size:14px;line-height:21px;color:${COLORS.muted};">${escapeHtml(input.note)}</p>
          </td>
        </tr>
        <tr>
          <td style="padding:18px 32px 26px;border-top:1px solid ${COLORS.border};background:${COLORS.header};font-size:12px;line-height:18px;color:${COLORS.muted};text-align:center;">
            ${input.footerNote ? `${escapeHtml(input.footerNote)}<br />` : ''}
            This is an automated message from ${restaurant}. Please do not reply.<br />
            &copy; ${year} Onset Way &middot; Restaurant Management System
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}
