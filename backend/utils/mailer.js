const axios = require('axios');

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * GitFlow Security & Welcome Mailer Utility
 * Supports Resend API (HTTPS-based, ideal for Vercel Serverless) with graceful local/dev fallback.
 */
async function sendSecurityWelcomeEmail({ email, username, name }) {
  if (!email || !email.includes('@')) {
    console.warn('[Mailer] Invalid email address skipped:', email);
    return { success: false, error: 'Invalid email' };
  }

  const displayName = escapeHtml(name || username || 'Desarrollador');
  const safeUsername = escapeHtml(username || '');
  const resendApiKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.EMAIL_FROM || 'GitFlow Security <onboarding@resend.dev>';

  const subject = '🛡️ Bienvenido a GitFlow - Notificación de Seguridad y Políticas de Uso';

  const htmlContent = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>Bienvenido a GitFlow</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b0f19; color: #f1f5f9; padding: 24px; margin: 0;">
  <div style="max-width: 600px; margin: 0 auto; background-color: #111827; border: 1px solid #1f2937; border-radius: 16px; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
    
    <!-- Header -->
    <div style="background: linear-gradient(135deg, #06b6d4 0%, #8b5cf6 100%); padding: 24px; text-align: center;">
      <h1 style="margin: 0; color: #020617; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">⚡ GitFlow</h1>
      <p style="margin: 4px 0 0 0; color: #0f172a; font-size: 13px; font-weight: 600;">Telemetría Ágil y Control de Integridad en Tiempo Real</p>
    </div>

    <!-- Body -->
    <div style="padding: 28px 24px;">
      <h2 style="margin-top: 0; color: #38bdf8; font-size: 20px;">¡Hola, ${displayName}! (@${safeUsername})</h2>
      
      <p style="line-height: 1.6; color: #cbd5e1; font-size: 14px;">
        Te damos la bienvenida a <strong>GitFlow</strong>. Tu cuenta de desarrollador ha sido verificada y asociada correctamente con tu perfil de GitHub y este correo electrónico.
      </p>

      <p style="line-height: 1.6; color: #cbd5e1; font-size: 14px;">
        GitFlow es una plataforma colaborativa para sincronización instantánea de eventos push de GitHub, telemetría de commits, trazabilidad de fallos con rollback automatizado y gestión ágil de salas protegidas con códigos temporales criptográficos.
      </p>

      <!-- Security Notice Card -->
      <div style="background-color: #0f172a; border-left: 4px solid #06b6d4; padding: 16px 20px; border-radius: 8px; margin: 24px 0;">
        <h3 style="margin: 0 0 10px 0; color: #06b6d4; font-size: 15px; font-weight: 700;">
          🔒 Normas y Políticas de Seguridad Antifraude:
        </h3>
        <ul style="margin: 0; padding-left: 20px; color: #94a3b8; font-size: 13px; line-height: 1.7;">
          <li><strong>Integridad del Código:</strong> Queda estrictamente prohibido introducir código malicioso, scripts destructivos o dependencias vulnerables en los repositorios vinculados.</li>
          <li><strong>Confidencialidad:</strong> No compartas con terceros los códigos temporales de acceso a las salas (OTP) ni tus credenciales o tokens de sesión JWT.</li>
          <li><strong>Validación en QA:</strong> Todo avance crítico debe pasar por la lista de chequeo técnico y auditoría de commits antes del cierre definitivo de tareas.</li>
          <li><strong>Trazabilidad y Auditoría:</strong> Cada commit vinculado es auditado por el motor de telemetría de GitFlow para detectar daños colaterales y habilitar reversiones seguras.</li>
        </ul>
      </div>

      <p style="line-height: 1.6; color: #94a3b8; font-size: 13px;">
        Al ingresar a la plataforma, aceptas operar bajo los estándares de desarrollo seguro y respetar los repositorios compartidos con tu equipo.
      </p>

      <div style="text-align: center; margin: 30px 0 10px 0;">
        <a href="https://git-flow-nu.vercel.app/dashboard" style="background-color: #06b6d4; color: #020617; padding: 12px 28px; border-radius: 12px; font-weight: 700; text-decoration: none; font-size: 14px; display: inline-block;">
          Ir al Panel de Salas
        </a>
      </div>
    </div>

    <!-- Footer -->
    <div style="background-color: #090d16; padding: 16px 24px; border-top: 1px solid #1e293b; text-align: center; font-size: 11px; color: #64748b;">
      <p style="margin: 0;">Este es un mensaje automático de seguridad generado por GitFlow.</p>
      <p style="margin: 4px 0 0 0;">Si tú no solicitaste este acceso, por favor reporta el incidente de inmediato al líder técnico de la sala.</p>
    </div>

  </div>
</body>
</html>
  `;

  const textContent = `
Bienvenido a GitFlow (@${username})!

Esta es una notificación de seguridad y bienvenida de GitFlow.
Tu cuenta ha sido vinculada correctamente con este correo electrónico.

GitFlow es una plataforma de telemetría ágil, control de commits y gestión de salas colaborativas sincronizadas con GitHub.

Políticas de Seguridad y Normas de Uso:
1. No introducir código malicioso ni comprometer la integridad del flujo de trabajo.
2. No compartir credenciales, tokens de acceso ni códigos temporales de sala.
3. Respetar los repositorios asignados y verificar los cambios antes de solicitar revisión en QA.
4. Las acciones de commits y despliegue son auditadas y registradas para prevenir fraudes.

Acceso a la plataforma: https://git-flow-nu.vercel.app/dashboard
  `.trim();

  // In test environment or test domains, avoid hitting live Resend API limits
  if (process.env.NODE_ENV === 'test' || email.endsWith('@example.com')) {
    return { success: true, simulated: true, id: 'test-mock-resend-id' };
  }

  // If Resend API key is provided, send through Resend HTTP API
  if (process.env.NODE_ENV === 'test' || email.endsWith('@example.com')) {
    return { success: true, simulated: true, id: 'test-mock-room-created-id' };
  }

  if (resendApiKey) {
    try {
      const response = await axios.post(
        'https://api.resend.com/emails',
        {
          from: fromEmail,
          to: [email],
          subject,
          html: htmlContent,
          text: textContent
        },
        {
          headers: {
            'Authorization': `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json'
          },
          timeout: 8000
        }
      );

      console.log(`[Mailer] Welcome email sent successfully via Resend to ${email} (ID: ${response.data?.id})`);
      return { success: true, id: response.data?.id };
    } catch (err) {
      console.error('[Mailer Resend Error]:', err.response?.data || err.message);
      // Don't throw: fallback cleanly
      return { success: false, error: err.response?.data || err.message, fallback: true };
    }
  }

  // Graceful development / pending configuration logging fallback
  console.log(`[Mailer DEV/INFO] Welcome & security email queued for ${email} (pending RESEND_API_KEY): "${subject}"`);
  return { success: true, simulated: true };
}

/**
 * GitFlow Room Created Notification Email
 */
async function sendRoomCreatedEmail({ email, username, name, projectName, roomCode }) {
  if (!email || !email.includes('@')) return { success: false, error: 'Invalid email' };

  const displayName = escapeHtml(name || username || 'Líder de Sala');
  const safeUsername = escapeHtml(username || '');
  const safeProjectName = escapeHtml(projectName || '');
  const safeRoomCode = escapeHtml(roomCode || '');
  const resendApiKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.EMAIL_FROM || 'GitFlow Security <onboarding@resend.dev>';
  const subject = `Sala creada en GitFlow: ${projectName}`;

  const htmlContent = `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Sala Creada - GitFlow</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b0f19; color: #f1f5f9; padding: 24px; margin: 0;">
  <div style="max-width: 600px; margin: 0 auto; background-color: #111827; border: 1px solid #1f2937; border-radius: 16px; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
    <div style="background: linear-gradient(135deg, #06b6d4 0%, #8b5cf6 100%); padding: 24px; text-align: center;">
      <h1 style="margin: 0; color: #020617; font-size: 24px; font-weight: 800;">⚡ GitFlow</h1>
      <p style="margin: 4px 0 0 0; color: #0f172a; font-size: 13px; font-weight: 600;">Confirmación de Creación de Sala Colaborativa</p>
    </div>
    <div style="padding: 28px 24px;">
      <h2 style="margin-top: 0; color: #38bdf8; font-size: 20px;">¡Felicitaciones, ${displayName}! (@${safeUsername})</h2>
      <p style="line-height: 1.6; color: #cbd5e1; font-size: 14px;">
        Has creado con éxito la sala <strong>"${safeProjectName}"</strong> en GitFlow y has sido asignado como <strong>Líder y Administrador</strong> de la misma.
      </p>
      <div style="background-color: #0f172a; border-left: 4px solid #10b981; padding: 16px 20px; border-radius: 8px; margin: 24px 0;">
        <h3 style="margin: 0 0 8px 0; color: #10b981; font-size: 14px; font-weight: 700;">Tu sala está protegida con código dinámico</h3>
        <p style="margin: 0; color: #94a3b8; font-size: 13px; line-height: 1.6;">
          Los desarrolladores que deseen unirse deberán ingresar el código OTP que se genera en la cabecera de la sala (rota cada 5 minutos por seguridad criptográfica).
        </p>
        ${safeRoomCode ? `<div style="margin-top: 12px; font-family: monospace; font-size: 18px; color: #38bdf8; background: #1e293b; padding: 8px 14px; border-radius: 6px; display: inline-block;">Código de acceso: <strong>${safeRoomCode}</strong></div>` : ''}
      </div>
      <div style="text-align: center; margin: 28px 0 10px 0;">
        <a href="https://git-flow-nu.vercel.app/dashboard" style="background-color: #06b6d4; color: #020617; padding: 12px 28px; border-radius: 12px; font-weight: 700; text-decoration: none; font-size: 14px; display: inline-block;">
          Gestionar mi Sala
        </a>
      </div>
    </div>
    <div style="background-color: #090d16; padding: 16px 24px; border-top: 1px solid #1e293b; text-align: center; font-size: 11px; color: #64748b;">
      <p style="margin: 0;">Notificación automática de auditoría de GitFlow.</p>
    </div>
  </div>
</body>
</html>
  `;

  const textContent = `
¡Felicitaciones ${displayName} (@${username})!
Has creado con éxito la sala "${projectName}" en GitFlow como Líder de la sala.
Ingresa al panel para gestionar tareas y telemetría: https://git-flow-nu.vercel.app/dashboard
  `.trim();

  if (process.env.NODE_ENV === 'test' || email.endsWith('@example.com')) {
    return { success: true, simulated: true, id: 'test-mock-room-created-id' };
  }

  if (resendApiKey) {
    try {
      const response = await axios.post('https://api.resend.com/emails', {
        from: fromEmail, to: [email], subject, html: htmlContent, text: textContent
      }, {
        headers: { 'Authorization': `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
        timeout: 8000
      });
      return { success: true, id: response.data?.id };
    } catch (err) {
      console.error('[Mailer Resend Error]:', err.response?.data || err.message);
      return { success: false, error: err.response?.data || err.message, fallback: true };
    }
  }

  console.log(`[Mailer DEV/INFO] Room created email queued for ${email} (pending RESEND_API_KEY): "${subject}"`);
  return { success: true, simulated: true };
}

/**
 * GitFlow Room Joined Notification Email
 */
async function sendRoomJoinedEmail({ email, username, name, projectName, role }) {
  if (!email || !email.includes('@')) return { success: false, error: 'Invalid email' };

  const displayName = escapeHtml(name || username || 'Desarrollador');
  const safeUsername = escapeHtml(username || '');
  const safeProjectName = escapeHtml(projectName || '');
  const safeRole = escapeHtml(role || 'Miembro');
  const resendApiKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.EMAIL_FROM || 'GitFlow Security <onboarding@resend.dev>';
  const subject = `Te has unido a la sala: "${projectName}" en GitFlow`;

  const htmlContent = `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Bienvenido a la Sala - GitFlow</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b0f19; color: #f1f5f9; padding: 24px; margin: 0;">
  <div style="max-width: 600px; margin: 0 auto; background-color: #111827; border: 1px solid #1f2937; border-radius: 16px; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
    <div style="background: linear-gradient(135deg, #06b6d4 0%, #8b5cf6 100%); padding: 24px; text-align: center;">
      <h1 style="margin: 0; color: #020617; font-size: 24px; font-weight: 800;">⚡ GitFlow</h1>
      <p style="margin: 4px 0 0 0; color: #0f172a; font-size: 13px; font-weight: 600;">Notificación de Incorporación a Sala</p>
    </div>
    <div style="padding: 28px 24px;">
      <h2 style="margin-top: 0; color: #38bdf8; font-size: 20px;">¡Hola, ${displayName}! (@${safeUsername})</h2>
      <p style="line-height: 1.6; color: #cbd5e1; font-size: 14px;">
        Te has incorporado exitosamente como <strong>${safeRole}</strong> a la sala colaborativa <strong>"${safeProjectName}"</strong>.
      </p>
      <div style="background-color: #0f172a; border-left: 4px solid #06b6d4; padding: 16px 20px; border-radius: 8px; margin: 24px 0;">
        <h3 style="margin: 0 0 8px 0; color: #06b6d4; font-size: 14px; font-weight: 700;">📋 Tu Flujo de Trabajo en la Sala:</h3>
        <ul style="margin: 0; padding-left: 20px; color: #94a3b8; font-size: 13px; line-height: 1.7;">
          <li>Revisa las tareas en el tablero Kanban y selecciona las asignadas a tu usuario.</li>
          <li>Cada commit que envíes a GitHub con la etiqueta de la tarea quedará registrado en la telemetría en vivo.</li>
          <li>Al terminar tu código, pasa la tarea a QA para revisión y aprobación del Líder.</li>
        </ul>
      </div>
      <div style="text-align: center; margin: 28px 0 10px 0;">
        <a href="https://git-flow-nu.vercel.app/dashboard" style="background-color: #06b6d4; color: #020617; padding: 12px 28px; border-radius: 12px; font-weight: 700; text-decoration: none; font-size: 14px; display: inline-block;">
          Ver Tablero de la Sala
        </a>
      </div>
    </div>
    <div style="background-color: #090d16; padding: 16px 24px; border-top: 1px solid #1e293b; text-align: center; font-size: 11px; color: #64748b;">
      <p style="margin: 0;">Notificación automática generada por GitFlow.</p>
    </div>
  </div>
</body>
</html>
  `;

  const textContent = `
¡Hola ${displayName} (@${username})!
Te has incorporado exitosamente a la sala "${projectName}" en GitFlow como ${role || 'Miembro'}.
Ingresa al tablero para colaborar con tu equipo: https://git-flow-nu.vercel.app/dashboard
  `.trim();

  if (process.env.NODE_ENV === 'test' || email.endsWith('@example.com')) {
    return { success: true, simulated: true, id: 'test-mock-room-created-id' };
  }

  if (resendApiKey) {
    try {
      const response = await axios.post('https://api.resend.com/emails', {
        from: fromEmail, to: [email], subject, html: htmlContent, text: textContent
      }, {
        headers: { 'Authorization': `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
        timeout: 8000
      });
      return { success: true, id: response.data?.id };
    } catch (err) {
      console.error('[Mailer Resend Error]:', err.response?.data || err.message);
      return { success: false, error: err.response?.data || err.message, fallback: true };
    }
  }

  console.log(`[Mailer DEV/INFO] Room joined email queued for ${email} (pending RESEND_API_KEY): "${subject}"`);
  return { success: true, simulated: true };
}

/**
 * GitFlow Room Activity Digest Email (corporate light design, sent after inactivity window)
 */
async function sendRoomDigestEmail({
  email,
  recipientName,
  projectName,
  projectId,
  actorGroups = [],
  totalEvents = 0,
  roomStats = null,
  githubRepo = '',
  inactivityHours = 3,
  periodStart = null,
  periodEnd = null
}) {
  if (!email || !email.includes('@')) return { success: false, error: 'Invalid email' };

  const displayName = recipientName || 'Integrante';
  const resendApiKey = process.env.RESEND_API_KEY;
  const resolveNotificationsSender = () => {
    if (process.env.EMAIL_NOTIFICATIONS_FROM) return process.env.EMAIL_NOTIFICATIONS_FROM;
    const raw = process.env.EMAIL_FROM || '';
    const match = raw.match(/<([^>]+)>/);
    if (match && match[1]) return `GitFlow Notificaciones <${match[1].trim()}>`;
    if (raw.includes('@')) return `GitFlow Notificaciones <${raw.trim()}>`;
    return 'GitFlow Notificaciones <onboarding@resend.dev>';
  };
  const fromEmail = resolveNotificationsSender();

  const subject = `Resumen de actividad en ${projectName} (${totalEvents} ${totalEvents === 1 ? 'cambio' : 'cambios'}) - GitFlow`;

  const escapeHtml = (s) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const firstRepo = String(githubRepo || '').split(',')[0].trim();

  const formatPeriod = () => {
    try {
      const startDate = periodStart ? new Date(periodStart) : null;
      const endDate = periodEnd ? new Date(periodEnd) : new Date();
      const dateStr = endDate.toLocaleDateString('es-CO', { day: 'numeric', month: 'short', year: 'numeric' });
      if (startDate && !Number.isNaN(startDate.getTime()) && !Number.isNaN(endDate.getTime())) {
        const t1 = startDate.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' });
        const t2 = endDate.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' });
        return t1 === t2 ? `${dateStr} · ${t2}` : `${dateStr} · ${t1} – ${t2}`;
      }
      return dateStr;
    } catch {
      return 'Sesión reciente';
    }
  };

  // Turn raw log text into executive HTML with discreet links and highlighted QA feedback
  const formatSummaryHtml = (item) => {
    const raw = String(item.summary || '').trim();
    const isQaReturn =
      item.action_type === 'QA_RETURNED' ||
      /^Devolvi[oó]\s+desde\s+QA/i.test(raw);

    if (isQaReturn) {
      const colonIdx = raw.indexOf(':');
      const lead = colonIdx !== -1 ? raw.slice(0, colonIdx).trim() : raw;
      const reason = colonIdx !== -1 ? raw.slice(colonIdx + 1).trim() : '';
      return `
        <div style="margin-bottom: 10px;">
          <div style="color: #111827; font-size: 13.5px; font-weight: 500; line-height: 1.55;">
            ${escapeHtml(lead)}
          </div>
          ${reason ? `
            <div style="margin-top: 6px; padding: 10px 12px; background-color: #FFFBEB; border: 1px solid #FDE68A; border-left: 3px solid #D97706; border-radius: 6px; color: #374151; font-size: 13px; line-height: 1.55;">
              <strong style="color: #92400E; font-weight: 600;">Cambios solicitados en QA:</strong> ${escapeHtml(reason)}
            </div>
          ` : ''}
        </div>
      `;
    }

    // Replace raw GitHub URLs with discreet corporate anchor labels
    const urlPattern = /(https?:\/\/[^\s)]+)/g;
    const parts = raw.split(urlPattern);
    const renderedParts = parts.map(part => {
      if (/^https?:\/\//i.test(part)) {
        const cleanUrl = part.replace(/[.,;)]+$/, '');
        const prMatch = cleanUrl.match(/\/pull\/(\d+)/i);
        const commitMatch = cleanUrl.match(/\/commit\/([a-f0-9]{7,40})/i);
        const label = prMatch
          ? `PR #${prMatch[1]}`
          : commitMatch
          ? `commit ${commitMatch[1].slice(0, 7)}`
          : 'ver enlace';
        return `<a href="${escapeHtml(cleanUrl)}" style="color: #2563EB; text-decoration: none; font-weight: 500;">${escapeHtml(label)}</a>`;
      }
      return escapeHtml(part);
    });

    // If item carries commit metadata hash without URL in text, append a subtle commit link when repo is known
    const metaHash = item.metadata?.hash || item.metadata?.commitHash;
    let commitLinkSuffix = '';
    if (metaHash && firstRepo && !raw.includes('http')) {
      const cleanHash = String(metaHash).slice(0, 7);
      const href = `https://github.com/${firstRepo}/commit/${cleanHash}`;
      commitLinkSuffix = ` (<a href="${escapeHtml(href)}" style="color: #2563EB; text-decoration: none; font-weight: 500;">${escapeHtml(cleanHash)}</a>)`;
    }

    return `
      <li style="margin-bottom: 8px; color: #374151; font-size: 13.5px; line-height: 1.6;">
        ${renderedParts.join('')}${commitLinkSuffix}
      </li>
    `;
  };

  const actorSectionsHtml = actorGroups
    .map(group => {
      const qaItems = [];
      const regularItems = [];
      for (const item of group.items || []) {
        const html = formatSummaryHtml(item);
        if (item.action_type === 'QA_RETURNED' || /^Devolvi[oó]\s+desde\s+QA/i.test(String(item.summary || ''))) {
          qaItems.push(html);
        } else {
          regularItems.push(html);
        }
      }

      return `
      <div style="background-color: #FAFAFA; border: 1px solid #E5E7EB; border-radius: 8px; padding: 16px 18px; margin: 16px 0;">
        <div style="margin: 0 0 10px 0; padding-bottom: 8px; border-bottom: 1px solid #E5E7EB;">
          <span style="color: #111827; font-size: 14px; font-weight: 600;">${escapeHtml(group.actorName)}</span>
          <span style="color: #6B7280; font-size: 12.5px; font-weight: 400; margin-left: 6px;">@${escapeHtml(group.actorUsername)}</span>
        </div>
        ${regularItems.length > 0 ? `<ul style="margin: 0; padding-left: 18px;">${regularItems.join('')}</ul>` : ''}
        ${qaItems.length > 0 ? `<div style="margin-top: ${regularItems.length > 0 ? '10px' : '0'};">${qaItems.join('')}</div>` : ''}
      </div>`;
    })
    .join('');

  const roomStatusHtml = roomStats
    ? `
      <div style="margin: 22px 0 8px 0;">
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: #6B7280; margin-bottom: 8px;">
          Estado actual de la sala
        </div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse: separate; border-spacing: 8px 0; margin: 0 -8px;">
          <tr>
            <td style="width: 25%; background-color: #F9FAFB; border: 1px solid #E5E7EB; border-radius: 6px; padding: 10px; text-align: center;">
              <div style="font-size: 17px; font-weight: 700; color: #111827;">${Number(roomStats.todo || 0)}</div>
              <div style="font-size: 11px; color: #6B7280; margin-top: 2px;">Por hacer</div>
            </td>
            <td style="width: 25%; background-color: #F9FAFB; border: 1px solid #E5E7EB; border-radius: 6px; padding: 10px; text-align: center;">
              <div style="font-size: 17px; font-weight: 700; color: #111827;">${Number(roomStats.inProgress || 0)}</div>
              <div style="font-size: 11px; color: #6B7280; margin-top: 2px;">En progreso</div>
            </td>
            <td style="width: 25%; background-color: #F9FAFB; border: 1px solid #E5E7EB; border-radius: 6px; padding: 10px; text-align: center;">
              <div style="font-size: 17px; font-weight: 700; color: #111827;">${Number(roomStats.review || 0)}</div>
              <div style="font-size: 11px; color: #6B7280; margin-top: 2px;">Revisión QA</div>
            </td>
            <td style="width: 25%; background-color: #F9FAFB; border: 1px solid #E5E7EB; border-radius: 6px; padding: 10px; text-align: center;">
              <div style="font-size: 17px; font-weight: 700; color: #111827;">${Number(roomStats.done || 0)}</div>
              <div style="font-size: 11px; color: #6B7280; margin-top: 2px;">Terminadas</div>
            </td>
          </tr>
        </table>
      </div>
    `
    : '';

  const htmlContent = `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Resumen de actividad - GitFlow</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #F4F5F7; color: #374151; padding: 32px 16px; margin: 0;">
  <div style="max-width: 600px; margin: 0 auto; background-color: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 10px; overflow: hidden;">
    <div style="padding: 24px 28px 18px 28px; border-bottom: 1px solid #E5E7EB; background-color: #FFFFFF;">
      <div style="font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: #6B7280; margin-bottom: 6px;">
        GitFlow · Reporte de actividad
      </div>
      <h1 style="margin: 0; color: #111827; font-size: 20px; font-weight: 600; letter-spacing: -0.01em;">
        ${escapeHtml(projectName)}
      </h1>
      <p style="margin: 6px 0 0 0; color: #6B7280; font-size: 13px;">
        ${escapeHtml(formatPeriod())} · ${totalEvents} ${totalEvents === 1 ? 'cambio registrado' : 'cambios registrados'}
      </p>
    </div>
    <div style="padding: 24px 28px;">
      <p style="margin: 0 0 12px 0; color: #111827; font-size: 14px; font-weight: 500;">
        Hola ${escapeHtml(displayName)},
      </p>
      <p style="margin: 0 0 16px 0; line-height: 1.6; color: #374151; font-size: 14px;">
        Al finalizar la ventana de trabajo reciente en <strong>${escapeHtml(projectName)}</strong>, este es el resumen consolidado de avances, entregas y revisiones registradas:
      </p>
      ${actorSectionsHtml}
      ${roomStatusHtml}
      <div style="margin: 24px 0 6px 0;">
        <a href="https://git-flow-nu.vercel.app/projects/${projectId}" style="background-color: #1F2937; color: #FFFFFF; padding: 10px 20px; border-radius: 6px; font-weight: 500; text-decoration: none; font-size: 13px; display: inline-block;">
          Abrir sala en GitFlow
        </a>
      </div>
    </div>
    <div style="background-color: #F9FAFB; padding: 14px 28px; border-top: 1px solid #E5E7EB; font-size: 12px; color: #6B7280;">
      <p style="margin: 0;">Notificación automática generada por GitFlow tras ${inactivityHours} horas sin nueva actividad en la sala.</p>
    </div>
  </div>
</body>
</html>
  `;

  const textLines = actorGroups.map(g => {
    const lines = (g.items || []).map(i => `  - ${i.summary}`).join('\n');
    return `${g.actorName} (@${g.actorUsername}):\n${lines}`;
  }).join('\n\n');

  const statusText = roomStats
    ? `\n\nEstado actual de la sala: Por hacer (${roomStats.todo}), En progreso (${roomStats.inProgress}), Revisión QA (${roomStats.review}), Terminadas (${roomStats.done}).`
    : '';

  const textContent = `Resumen de actividad en ${projectName} (${totalEvents} cambios)\n\n${textLines}${statusText}\n\nAbrir sala: https://git-flow-nu.vercel.app/projects/${projectId}`;

  if (process.env.NODE_ENV === 'test' || email.endsWith('@example.com')) {
    return { success: true, simulated: true, id: 'test-mock-digest-id', html: htmlContent, subject };
  }

  if (resendApiKey) {
    try {
      const response = await axios.post('https://api.resend.com/emails', {
        from: fromEmail, to: [email], subject, html: htmlContent, text: textContent
      }, {
        headers: { 'Authorization': `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
        timeout: 8000
      });
      console.log(`[Mailer] Room digest sent to ${email} (ID: ${response.data?.id})`);
      return { success: true, id: response.data?.id };
    } catch (err) {
      console.error('[Mailer Digest Error]:', err.response?.data || err.message);
      return { success: false, error: err.response?.data || err.message, fallback: true };
    }
  }

  console.log(`[Mailer DEV/INFO] Room digest queued for ${email} (pending RESEND_API_KEY): "${subject}"`);
  return { success: true, simulated: true, html: htmlContent, subject };
}

/**
 * GitFlow Immediate Task Assigned Email (corporate light design)
 */
async function sendTaskAssignedEmail({
  email,
  recipientName,
  assignedByUsername,
  projectName,
  projectId,
  taskId,
  taskTitle,
  priority = 'MEDIUM',
  description = '',
  instructions = ''
}) {
  if (!email || !email.includes('@')) return { success: false, error: 'Invalid email' };

  const resendApiKey = process.env.RESEND_API_KEY;
  const resolveNotificationsSender = () => {
    if (process.env.EMAIL_NOTIFICATIONS_FROM) return process.env.EMAIL_NOTIFICATIONS_FROM;
    const raw = process.env.EMAIL_FROM || '';
    const match = raw.match(/<([^>]+)>/);
    if (match && match[1]) return `GitFlow Notificaciones <${match[1].trim()}>`;
    if (raw.includes('@')) return `GitFlow Notificaciones <${raw.trim()}>`;
    return 'GitFlow Notificaciones <onboarding@resend.dev>';
  };
  const fromEmail = resolveNotificationsSender();

  const priorityLabel = {
    URGENT: 'Urgente',
    HIGH: 'Alta',
    MEDIUM: 'Media',
    LOW: 'Baja'
  }[String(priority || '').toUpperCase()] || 'Media';

  const subject = `Nueva tarea asignada (#${taskId}) en ${projectName} - GitFlow`;

  const htmlContent = `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Nueva tarea asignada - GitFlow</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #F4F5F7; color: #374151; padding: 32px 16px; margin: 0;">
  <div style="max-width: 600px; margin: 0 auto; background-color: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 10px; overflow: hidden;">
    <div style="padding: 22px 28px 16px 28px; border-bottom: 1px solid #E5E7EB;">
      <div style="font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: #6B7280; margin-bottom: 6px;">
        GitFlow · Asignación de tarea
      </div>
      <h1 style="margin: 0; color: #111827; font-size: 18px; font-weight: 600;">
        #${escapeHtml(taskId)} ${escapeHtml(taskTitle)}
      </h1>
      <p style="margin: 6px 0 0 0; color: #6B7280; font-size: 13px;">
        Proyecto: ${escapeHtml(projectName)} · Prioridad: ${escapeHtml(priorityLabel)}
      </p>
    </div>
    <div style="padding: 22px 28px;">
      <p style="margin: 0 0 12px 0; color: #111827; font-size: 14px;">
        Hola ${escapeHtml(recipientName || 'Integrante')},
      </p>
      <p style="margin: 0 0 16px 0; line-height: 1.6; color: #374151; font-size: 14px;">
        <strong>@${escapeHtml(assignedByUsername || 'equipo')}</strong> te asignó esta tarea en <strong>${escapeHtml(projectName)}</strong>.
      </p>
      ${description ? `
        <div style="background-color: #FAFAFA; border: 1px solid #E5E7EB; border-radius: 6px; padding: 12px 14px; margin-bottom: 12px; font-size: 13px; color: #374151; line-height: 1.55;">
          <strong style="color: #111827; display: block; margin-bottom: 4px;">Descripción</strong>
          ${escapeHtml(description)}
        </div>
      ` : ''}
      ${instructions ? `
        <div style="background-color: #F9FAFB; border: 1px solid #E5E7EB; border-left: 3px solid #2563EB; border-radius: 6px; padding: 12px 14px; margin-bottom: 16px; font-size: 13px; color: #374151; line-height: 1.55; white-space: pre-line;">
          <strong style="color: #111827; display: block; margin-bottom: 4px;">Instrucciones iniciales</strong>
          ${escapeHtml(instructions)}
        </div>
      ` : ''}
      <div style="margin-top: 20px;">
        <a href="https://git-flow-nu.vercel.app/projects/${projectId}?tab=kanban" style="background-color: #1F2937; color: #FFFFFF; padding: 10px 20px; border-radius: 6px; font-weight: 500; text-decoration: none; font-size: 13px; display: inline-block;">
          Ver tarea en GitFlow
        </a>
      </div>
    </div>
    <div style="background-color: #F9FAFB; padding: 12px 28px; border-top: 1px solid #E5E7EB; font-size: 12px; color: #6B7280;">
      Notificación automática inmediata de GitFlow.
    </div>
  </div>
</body>
</html>
  `;

  const textContent = `Nueva tarea asignada (#${taskId}) en ${projectName}: ${taskTitle}\nAsignada por @${assignedByUsername || 'equipo'} | Prioridad: ${priorityLabel}\n\nVer tablero: https://git-flow-nu.vercel.app/projects/${projectId}?tab=kanban`;

  if (process.env.NODE_ENV === 'test' || email.endsWith('@example.com')) {
    return { success: true, simulated: true, id: 'test-mock-task-assigned-id', html: htmlContent, subject };
  }

  if (resendApiKey) {
    try {
      const response = await axios.post('https://api.resend.com/emails', {
        from: fromEmail, to: [email], subject, html: htmlContent, text: textContent
      }, {
        headers: { 'Authorization': `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
        timeout: 8000
      });
      console.log(`[Mailer] Task assigned email sent to ${email} (ID: ${response.data?.id})`);
      return { success: true, id: response.data?.id };
    } catch (err) {
      console.error('[Mailer Task Assigned Error]:', err.response?.data || err.message);
      return { success: false, error: err.response?.data || err.message, fallback: true };
    }
  }

  return { success: true, simulated: true, html: htmlContent, subject };
}

/**
 * GitFlow Automated Commit Review Feedback Email (corporate light design)
 */
async function sendCommitReviewEmail({
  email,
  recipientName,
  projectName,
  projectId,
  commitHash,
  commitMessage,
  commitUrl = '',
  taskId = null,
  taskTitle = '',
  status = 'WARN',
  summary = '',
  findings = [],
  engine = 'static'
}) {
  if (!email || !email.includes('@')) return { success: false, error: 'Invalid email' };

  const resendApiKey = process.env.RESEND_API_KEY;
  const resolveNotificationsSender = () => {
    if (process.env.EMAIL_NOTIFICATIONS_FROM) return process.env.EMAIL_NOTIFICATIONS_FROM;
    const raw = process.env.EMAIL_FROM || '';
    const match = raw.match(/<([^>]+)>/);
    if (match && match[1]) return `GitFlow Notificaciones <${match[1].trim()}>`;
    if (raw.includes('@')) return `GitFlow Notificaciones <${raw.trim()}>`;
    return 'GitFlow Notificaciones <onboarding@resend.dev>';
  };
  const fromEmail = resolveNotificationsSender();

  const statusLabel = status === 'ISSUE' ? 'Observaciones críticas' : status === 'WARN' ? 'Observaciones por revisar' : 'Sin observaciones';
  const subject = `Revisión automática de commit ${String(commitHash || '').slice(0, 7)} en ${projectName} - GitFlow`;

  const typeLabelMap = {
    SECURITY: 'Seguridad',
    BUG: 'Funcionamiento',
    TASK_REQUIREMENT: 'Requisito de tarea'
  };

  const severityStyleMap = {
    HIGH: { bg: '#FEF2F2', border: '#FECACA', accent: '#DC2626', text: '#991B1B', label: 'Alta' },
    MEDIUM: { bg: '#FFFBEB', border: '#FDE68A', accent: '#D97706', text: '#92400E', label: 'Media' },
    LOW: { bg: '#F9FAFB', border: '#E5E7EB', accent: '#4B5563', text: '#374151', label: 'Baja' }
  };

  const findingsHtml = (findings || [])
    .slice(0, 10)
    .map(f => {
      const sev = severityStyleMap[String(f.severity || 'MEDIUM').toUpperCase()] || severityStyleMap.MEDIUM;
      const typeLabel = typeLabelMap[String(f.type || 'BUG').toUpperCase()] || 'Revisión';
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '';
      return `
        <div style="background-color: ${sev.bg}; border: 1px solid ${sev.border}; border-left: 3px solid ${sev.accent}; border-radius: 6px; padding: 12px 14px; margin-bottom: 10px;">
          <div style="font-size: 11.5px; font-weight: 600; color: ${sev.text}; margin-bottom: 4px;">
            ${escapeHtml(typeLabel)} · Prioridad ${escapeHtml(sev.label)}${loc ? ` · ${escapeHtml(loc)}` : ''}
          </div>
          <div style="font-size: 13px; color: #111827; line-height: 1.5; margin-bottom: 4px;">
            <strong>Hallazgo:</strong> ${escapeHtml(f.problem || '')}
          </div>
          ${f.howToFix ? `
            <div style="font-size: 13px; color: #374151; line-height: 1.5;">
              <strong>Cómo solucionarlo:</strong> ${escapeHtml(f.howToFix)}
            </div>
          ` : ''}
        </div>
      `;
    })
    .join('');

  const htmlContent = `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Revisión automática de commit - GitFlow</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #F4F5F7; color: #374151; padding: 32px 16px; margin: 0;">
  <div style="max-width: 600px; margin: 0 auto; background-color: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 10px; overflow: hidden;">
    <div style="padding: 22px 28px 16px 28px; border-bottom: 1px solid #E5E7EB;">
      <div style="font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: #6B7280; margin-bottom: 6px;">
        GitFlow · Revisión automática de código
      </div>
      <h1 style="margin: 0; color: #111827; font-size: 18px; font-weight: 600;">
        Commit ${escapeHtml(String(commitHash || '').slice(0, 7))} · ${escapeHtml(statusLabel)}
      </h1>
      <p style="margin: 6px 0 0 0; color: #6B7280; font-size: 13px;">
        ${escapeHtml(projectName)}${taskId ? ` · Tarea #${escapeHtml(taskId)}` : ''} · Motor: ${escapeHtml(engine)}
      </p>
    </div>
    <div style="padding: 22px 28px;">
      <p style="margin: 0 0 10px 0; color: #111827; font-size: 14px;">
        Hola ${escapeHtml(recipientName || 'Desarrollador')},
      </p>
      <p style="margin: 0 0 14px 0; line-height: 1.6; color: #374151; font-size: 14px;">
        Se revisaron los cambios de tu commit <strong>"${escapeHtml(commitMessage || '')}"</strong>${taskTitle ? ` frente a la tarea <strong>#${escapeHtml(taskId)} ${escapeHtml(taskTitle)}</strong>` : ''}.
      </p>
      ${summary ? `
        <p style="margin: 0 0 16px 0; font-size: 13.5px; color: #374151; line-height: 1.55;">
          ${escapeHtml(summary)}
        </p>
      ` : ''}
      ${findingsHtml}
      <div style="margin-top: 20px;">
        <a href="https://git-flow-nu.vercel.app/projects/${projectId}?tab=telemetry" style="background-color: #1F2937; color: #FFFFFF; padding: 10px 20px; border-radius: 6px; font-weight: 500; text-decoration: none; font-size: 13px; display: inline-block;">
          Ver detalle en GitFlow
        </a>
        ${commitUrl && /^https:\/\//i.test(commitUrl) ? `
          <a href="${escapeHtml(commitUrl)}" style="color: #2563EB; text-decoration: none; font-size: 13px; font-weight: 500; margin-left: 16px;">
            Abrir commit en GitHub
          </a>
        ` : ''}
      </div>
    </div>
    <div style="background-color: #F9FAFB; padding: 12px 28px; border-top: 1px solid #E5E7EB; font-size: 12px; color: #6B7280;">
      Revisión preventiva generada automáticamente por GitFlow para apoyar el control de calidad del equipo.
    </div>
  </div>
</body>
</html>
  `;

  const textLines = (findings || [])
    .slice(0, 10)
    .map(f => `- [${f.type || 'BUG'} / ${f.severity || 'MEDIUM'}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}: ` : ''}${f.problem} -> Solución: ${f.howToFix || 'Revisar cambio.'}`)
    .join('\n');

  const textContent = `Revisión automática de commit ${String(commitHash || '').slice(0, 7)} en ${projectName} (${statusLabel})\n\n${summary}\n\n${textLines}\n\nVer en GitFlow: https://git-flow-nu.vercel.app/projects/${projectId}?tab=telemetry`;

  if (process.env.NODE_ENV === 'test' || email.endsWith('@example.com')) {
    return { success: true, simulated: true, id: 'test-mock-commit-review-id', html: htmlContent, subject };
  }

  if (resendApiKey) {
    try {
      const response = await axios.post('https://api.resend.com/emails', {
        from: fromEmail, to: [email], subject, html: htmlContent, text: textContent
      }, {
        headers: { 'Authorization': `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
        timeout: 8000
      });
      console.log(`[Mailer] Commit review email sent to ${email} (ID: ${response.data?.id})`);
      return { success: true, id: response.data?.id };
    } catch (err) {
      console.error('[Mailer Commit Review Error]:', err.response?.data || err.message);
      return { success: false, error: err.response?.data || err.message, fallback: true };
    }
  }

  return { success: true, simulated: true, html: htmlContent, subject };
}

module.exports = {
  sendSecurityWelcomeEmail,
  sendRoomCreatedEmail,
  sendRoomJoinedEmail,
  sendRoomDigestEmail,
  sendTaskAssignedEmail,
  sendCommitReviewEmail
};
