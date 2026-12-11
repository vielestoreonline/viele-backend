const { Resend } = require('resend');

// Initialize Resend with API key
const resend = process.env.RESEND_API_KEY 
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

const FROM_EMAIL = process.env.FROM_EMAIL || 'onboarding@resend.dev';
const APP_URL = process.env.FRONTEND_URL || 'https://www.viele.store';

  // Debug: log if email service is initialized
console.log('[EMAIL DEBUG] RESEND_API_KEY present:', !!process.env.RESEND_API_KEY);
console.log('[EMAIL DEBUG] FROM_EMAIL:', FROM_EMAIL);
console.log('[EMAIL DEBUG] resend client initialized:', !!resend);

// Check if email service is available
function isEmailEnabled() {
  return !!resend;
}

// ==========================================
// WELCOME EMAIL (after signup)
// ==========================================
async function sendWelcomeEmail({ to, name }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Welcome email to:', to);
    return { id: 'mock-welcome-' + Date.now() };
  }

  try {
    console.log('[EMAIL DEBUG] Attempting to send to:', to, 'from:', FROM_EMAIL);
    const result = await resend.emails.send({
      from: `Viele <${FROM_EMAIL}>`,
      to,
      subject: 'Welcome to Viele!',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: #000; color: #fff; padding: 30px; text-align: center;">
            <h1 style="margin: 0; font-size: 28px; letter-spacing: 2px;">VIELE</h1>
            <p style="margin: 10px 0 0; opacity: 0.8;">Discover the Undiscovered</p>
          </div>
          
          <div style="padding: 40px 30px;">
            <h2 style="font-size: 24px; margin-bottom: 20px;">Welcome, ${name}!</h2>
            <p style="font-size: 16px; line-height: 1.6; color: #333;">
              Thanks for joining Viele — the curated marketplace for emerging fashion designers.
            </p>
            <p style="font-size: 16px; line-height: 1.6; color: #333;">
              Start exploring unique pieces from independent brands around the world.
            </p>
            
            <div style="text-align: center; margin: 30px 0;">
              <a href="${APP_URL}/shop" 
                 style="background: #000; color: #fff; padding: 15px 40px; text-decoration: none; border-radius: 30px; font-size: 16px; display: inline-block;">
                Start Exploring
              </a>
            </div>
            
            <p style="font-size: 14px; color: #999; margin-top: 40px;">
              If you didn't create this account, please ignore this email.
            </p>
          </div>
          
          <div style="background: #f5f5f5; padding: 20px 30px; text-align: center; font-size: 12px; color: #999;">
            <p>Viele Marketplace • London, UK</p>
            <p><a href="${APP_URL}/legal/privacy-policy" style="color: #999;">Privacy Policy</a></p>
          </div>
        </div>
      `,
    });

    console.log('[EMAIL DEBUG] Resend raw result:', JSON.stringify(result));

    console.log(`Welcome email sent to ${to}:`, result.data.id);
    return result;
  } catch (error) {
    console.error('Failed to send welcome email:', error);
    throw error;
  }
}

// ==========================================
// PASSWORD RESET EMAIL
// ==========================================
async function sendPasswordResetEmail({ to, name, resetToken }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Password reset email to:', to, 'Token:', resetToken);
    return { id: 'mock-reset-' + Date.now() };
  }

  const resetUrl = `${APP_URL}/reset-password?token=${resetToken}`;

  try {
    const result = await resend.emails.send({
      from: `Viele <${FROM_EMAIL}>`,
      to,
      subject: 'Reset Your Viele Password',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: #000; color: #fff; padding: 30px; text-align: center;">
            <h1 style="margin: 0; font-size: 28px; letter-spacing: 2px;">VIELE</h1>
          </div>
          
          <div style="padding: 40px 30px;">
            <h2 style="font-size: 24px; margin-bottom: 20px;">Reset Your Password</h2>
            <p style="font-size: 16px; line-height: 1.6; color: #333;">
              Hi ${name || 'there'},
            </p>
            <p style="font-size: 16px; line-height: 1.6; color: #333;">
              We received a request to reset your Viele password. Click the button below to set a new password:
            </p>
            
            <div style="text-align: center; margin: 30px 0;">
              <a href="${resetUrl}" 
                 style="background: #000; color: #fff; padding: 15px 40px; text-decoration: none; border-radius: 30px; font-size: 16px; display: inline-block;">
                Reset Password
              </a>
            </div>
            
            <p style="font-size: 14px; color: #999; margin-top: 30px;">
              This link will expire in 1 hour. If you didn't request this, you can safely ignore this email.
            </p>
            
            <p style="font-size: 14px; color: #999;">
              Can't click the button? Copy and paste this link:<br>
              <span style="word-break: break-all;">${resetUrl}</span>
            </p>
          </div>
          
          <div style="background: #f5f5f5; padding: 20px 30px; text-align: center; font-size: 12px; color: #999;">
            <p>Viele Marketplace • London, UK</p>
          </div>
        </div>
      `,
    });

    console.log(`Password reset email sent to ${to}:`, result.data.id);
    return result;
  } catch (error) {
    console.error('Failed to send password reset email:', error);
    throw error;
  }
}

// ==========================================
// ORDER CONFIRMATION EMAIL (to buyer)
// ==========================================
async function sendOrderConfirmationEmail({ to, name, orderId, items, total, shippingAddress, discountCode, discountAmount }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Order confirmation to:', to, 'Order:', orderId);
    return { id: 'mock-order-' + Date.now() };
  }

  const itemsHtml = items.map(item => `
    <tr>
      <td style="padding: 10px; border-bottom: 1px solid #eee;">
        <img src="${item.image}" alt="${item.name}" style="width: 60px; height: 60px; object-fit: cover; border-radius: 8px;">
      </td>
      <td style="padding: 10px; border-bottom: 1px solid #eee;">
        <p style="margin: 0; font-weight: 600;">${item.name}</p>
        <p style="margin: 5px 0 0; color: #999; font-size: 14px;">${[item.size, item.color].filter(Boolean).join(' · ')}${[item.size, item.color].some(Boolean) ? ' · ' : ''}Qty: ${item.quantity}</p>
      </td>
      <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: right;">
        £${(item.price * item.quantity).toFixed(2)}
      </td>
    </tr>
  `).join('');

  const discountRow = discountAmount > 0 ? `
    <tr>
      <td colspan="2" style="padding: 10px; text-align: right; color: #15803d;">Discount${discountCode ? ` (${discountCode})` : ''}</td>
      <td style="padding: 10px; text-align: right; color: #15803d;">−£${Number(discountAmount).toFixed(2)}</td>
    </tr>` : '';

  try {
    const result = await resend.emails.send({
      from: `Viele Orders <${FROM_EMAIL}>`,
      to,
      subject: `Order received #${orderId}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: #000; color: #fff; padding: 30px; text-align: center;">
            <h1 style="margin: 0; font-size: 28px; letter-spacing: 2px;">VIELE</h1>
          </div>
          
          <div style="padding: 40px 30px;">
            <h2 style="font-size: 24px; margin-bottom: 10px;">Payment received</h2>
            <p style="color: #999; margin-bottom: 30px;">Order #${orderId}</p>
            
            <p style="font-size: 16px; line-height: 1.6; color: #333;">
              Hi ${name || 'there'}, thanks for your order. Your payment has been received and the seller will confirm your order shortly.
            </p>
            
            <div style="background: #f5f5f5; border-radius: 12px; padding: 20px; margin: 30px 0;">
              <h3 style="margin: 0 0 15px; font-size: 16px;">Order Summary</h3>
              <table style="width: 100%; border-collapse: collapse;">
                ${itemsHtml}
                ${discountRow}
                <tr>
                  <td colspan="2" style="padding: 10px; text-align: right; font-weight: 600;">Total paid</td>
                  <td style="padding: 10px; text-align: right; font-weight: 600;">£${Number(total).toFixed(2)}</td>
                </tr>
              </table>
            </div>
            
            <div style="background: #f5f5f5; border-radius: 12px; padding: 20px; margin: 20px 0;">
              <h3 style="margin: 0 0 10px; font-size: 16px;">Shipping Address</h3>
              <p style="margin: 0; color: #555; line-height: 1.6;">
                ${shippingAddress.fullName || shippingAddress.name || ''}<br>
                ${shippingAddress.street || shippingAddress.address || ''}<br>
                ${shippingAddress.city}, ${shippingAddress.postcode}
              </p>
            </div>
            
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin: 20px 0;">
              <p style="margin: 0; color: #334155; font-size: 14px; line-height: 1.6;">
                <strong>Tracking your return window:</strong> You have 14 days from delivery to request a return. Follow your seller's tracking updates on Track Order.
              </p>
            </div>
            
            <div style="text-align: center; margin: 30px 0;">
              <a href="${APP_URL}/track" 
                 style="background: #000; color: #fff; padding: 15px 40px; text-decoration: none; border-radius: 30px; font-size: 16px; display: inline-block;">
                Track Order
              </a>
            </div>
          </div>
          
          <div style="background: #f5f5f5; padding: 20px 30px; text-align: center; font-size: 12px; color: #999;">
            <p>Viele Marketplace • London, UK</p>
            <p>Questions? Reply to this email or contact support.</p>
          </div>
        </div>
      `,
    });

    console.log(`Order confirmation sent to ${to}:`, result.data.id);
    return result;
  } catch (error) {
    console.error('Failed to send order confirmation:', error);
    throw error;
  }
}

// ==========================================
// SELLER ORDER NOTIFICATION
// ==========================================
async function sendSellerOrderNotification({ to, sellerName, orderId, items, total }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Seller notification to:', to, 'Order:', orderId);
    return { id: 'mock-seller-' + Date.now() };
  }

  try {
    const result = await resend.emails.send({
      from: `Viele Seller <${FROM_EMAIL}>`,
      to,
      subject: `New Order #${orderId}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: #000; color: #fff; padding: 30px; text-align: center;">
            <h1 style="margin: 0; font-size: 28px; letter-spacing: 2px;">VIELE</h1>
            <p style="margin: 10px 0 0; opacity: 0.8;">Seller Dashboard</p>
          </div>
          
          <div style="padding: 40px 30px;">
            <h2 style="font-size: 24px; margin-bottom: 10px;">You Have a New Order!</h2>
            <p style="color: #999; margin-bottom: 30px;">Order #${orderId}</p>
            
            <p style="font-size: 16px; line-height: 1.6; color: #333;">
              Hi ${sellerName},
            </p>
            <p style="font-size: 16px; line-height: 1.6; color: #333;">
              A customer has placed an order. Please prepare the items for shipping within 3 business days.
            </p>
            
            <div style="background: #f5f5f5; border-radius: 12px; padding: 20px; margin: 30px 0;">
              <h3 style="margin: 0 0 15px; font-size: 16px;">Order Details</h3>
              <p style="margin: 0 0 10px;"><strong>Items:</strong> ${items.length} item(s)</p>
              <p style="margin: 0 0 10px;"><strong>Total:</strong> £${total.toFixed(2)}</p>
              <p style="margin: 0; color: #666;">You will receive £${(total * 0.9).toFixed(2)} after our 10% platform fee.</p>
            </div>
            
            <div style="text-align: center; margin: 30px 0;">
              <a href="${APP_URL}/seller/orders" 
                 style="background: #000; color: #fff; padding: 15px 40px; text-decoration: none; border-radius: 30px; font-size: 16px; display: inline-block;">
                View Order
              </a>
            </div>
          </div>
          
          <div style="background: #f5f5f5; padding: 20px 30px; text-align: center; font-size: 12px; color: #999;">
            <p>Viele Marketplace • Seller Support</p>
          </div>
        </div>
      `,
    });

    console.log(`Seller notification sent to ${to}:`, result.data.id);
    return result;
  } catch (error) {
    console.error('Failed to send seller notification:', error);
    throw error;
  }
}

// ==========================================
// PAYOUT CONFIRMATION EMAIL (to seller)
// ==========================================
async function sendPayoutConfirmationEmail({ to, sellerName, amount, reference }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Payout confirmation to:', to, 'Amount:', amount);
    return { id: 'mock-payout-' + Date.now() };
  }

  try {
    const result = await resend.emails.send({
      from: `Viele Payments <${FROM_EMAIL}>`,
      to,
      subject: 'Your Viele payout is on its way',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: #000; color: #fff; padding: 30px; text-align: center;">
            <h1 style="margin: 0; font-size: 28px; letter-spacing: 2px;">VIELE</h1>
          </div>
          
          <div style="padding: 40px 30px; text-align: center;">
            <h2 style="font-size: 24px; margin-bottom: 20px;">Payout processed</h2>
            <p style="font-size: 16px; color: #333;">Hi ${sellerName},</p>
            
            <div style="background: #e8f5e9; border-radius: 12px; padding: 30px; margin: 30px 0;">
              <p style="margin: 0 0 10px; color: #2e7d32; font-size: 14px;">AMOUNT</p>
              <p style="margin: 0; font-size: 36px; font-weight: bold; color: #2e7d32;">£${parseFloat(amount).toFixed(2)}</p>
              ${reference ? `<p style="margin: 10px 0 0; color: #666; font-size: 13px;">Transfer ref: ${reference}</p>` : ''}
            </div>
            
            <p style="font-size: 14px; color: #999;">
              Funds usually reach your bank within 3–5 business days via Stripe.
            </p>
          </div>
          
          <div style="background: #f5f5f5; padding: 20px 30px; text-align: center; font-size: 12px; color: #999;">
            <p>Viele Marketplace • Seller Payments</p>
          </div>
        </div>
      `,
    });

    console.log(`Payout confirmation sent to ${to}:`, result.data.id);
    return result;
  } catch (error) {
    console.error('Failed to send payout confirmation:', error);
    throw error;
  }
}

// Shipping notification: seller added tracking / order shipped
async function sendShippingUpdateEmail({ to, name, orderId, carrier, trackingNumber, trackingUrl }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Shipping update to:', to, 'Order:', orderId);
    return { id: 'mock-shipping-' + Date.now() };
  }

  const trackButton = trackingUrl
    ? `<div style="text-align: center; margin: 24px 0;">
         <a href="${trackingUrl}" style="display: inline-block; background: #000; color: #fff; padding: 14px 32px; border-radius: 999px; text-decoration: none; font-weight: 600;">Track your parcel</a>
       </div>`
    : '';

  try {
    const result = await resend.emails.send({
      from: `Viele Orders <${FROM_EMAIL}>`,
      to,
      subject: `Your order #${orderId} has shipped`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <h1 style="font-size: 24px; margin-bottom: 8px;">Your order is on its way!</h1>
          <p style="color: #555;">Hi ${name}, great news — your order <strong>#${orderId}</strong> has shipped.</p>
          <div style="background: #f9fafb; border-radius: 12px; padding: 20px; margin: 20px 0;">
            <p style="margin: 0 0 8px;"><strong>Carrier:</strong> ${carrier}</p>
            <p style="margin: 0;"><strong>Tracking number:</strong> ${trackingNumber}</p>
          </div>
          ${trackButton}
          <p style="color: #555;">You can also follow your order anytime on your
            <a href="https://www.viele.store/track" style="color: #000;">Track Orders</a> page.</p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;">
          <p style="color: #999; font-size: 12px;">Viele — fashion from emerging brands</p>
        </div>
      `,
    });

    console.log(`Shipping update sent to ${to}:`, result.data?.id);
    return result;
  } catch (error) {
    console.error('Failed to send shipping update:', error);
    throw error;
  }
}

// New product alert for store followers
async function sendNewProductEmail({ to, followerName, storeName, productName, productPrice, storeUrl }) {
  if (!resend) {
    console.log('[EMAIL MOCK] New product alert to:', to, 'Product:', productName);
    return { id: 'mock-newproduct-' + Date.now() };
  }

  try {
    const result = await resend.emails.send({
      from: `Viele <${FROM_EMAIL}>`,
      to,
      subject: `New drop from ${storeName}: ${productName}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <h1 style="font-size: 24px; margin-bottom: 8px;">New drop from ${storeName}</h1>
          <p style="color: #555;">Hi ${followerName}, a store you follow just listed something new.</p>
          <div style="background: #f9fafb; border-radius: 12px; padding: 20px; margin: 20px 0;">
            <p style="margin: 0; font-weight: 600; font-size: 18px;">${productName}</p>
            <p style="margin: 8px 0 0; color: #555;">£${Number(productPrice).toFixed(2)}</p>
          </div>
          <div style="text-align: center; margin: 24px 0;">
            <a href="${storeUrl}" style="display: inline-block; background: #000; color: #fff; padding: 14px 32px; border-radius: 999px; text-decoration: none; font-weight: 600;">View the drop</a>
          </div>
          <p style="color: #999; font-size: 12px;">You're receiving this because you follow ${storeName} on Viele.</p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;">
          <p style="color: #999; font-size: 12px;">Viele — fashion from emerging brands</p>
        </div>
      `,
    });

    console.log(`New product alert sent to ${to}:`, result.data?.id);
    return result;
  } catch (error) {
    console.error('Failed to send new product email:', error);
    throw error;
  }
}

// Invite email: sent by the owner to waitlist members they're letting in
async function sendInviteEmail({ to }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Invite to:', to);
    return { id: 'mock-invite-' + Date.now() };
  }

  try {
    const result = await resend.emails.send({
      from: `Viele <${FROM_EMAIL}>`,
      to,
      subject: "You're invited to Viele",
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <h1 style="font-size: 24px; margin-bottom: 8px;">You're in.</h1>
          <p style="color: #555;">You've been invited to shop Viele — a curated marketplace for emerging fashion brands.</p>
          <div style="text-align: center; margin: 24px 0;">
            <a href="https://www.viele.store" style="display: inline-block; background: #000; color: #fff; padding: 14px 32px; border-radius: 999px; text-decoration: none; font-weight: 600;">Enter Viele</a>
          </div>
          <p style="color: #555;">Sign up with <strong>${to}</strong> to get through the door.</p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;">
          <p style="color: #999; font-size: 12px;">Viele — fashion from emerging brands</p>
        </div>
      `,
    });

    console.log(`Invite sent to ${to}:`, result.data?.id);
    return result;
  } catch (error) {
    console.error('Failed to send invite:', error);
    throw error;
  }
}

// Swap accepted: both parties get the good news
async function sendSwapAcceptedEmail({ to, name, partnerUsername, yourItem, theirItem }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Swap accepted to:', to);
    return { id: 'mock-swap-' + Date.now() };
  }

  try {
    const result = await resend.emails.send({
      from: `Viele <${FROM_EMAIL}>`,
      to,
      subject: 'Swap accepted!',
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <h1 style="font-size: 24px; margin-bottom: 8px;">Swap accepted!</h1>
          <p style="color: #555;">Hi ${name}, <strong>@${partnerUsername}</strong> accepted your swap on Viele.</p>
          <div style="background: #f9fafb; border-radius: 12px; padding: 20px; margin: 20px 0;">
            <p style="margin: 0;"><strong>You receive:</strong> ${theirItem}</p>
            <p style="margin: 8px 0 0;"><strong>They receive:</strong> ${yourItem}</p>
          </div>
          <p style="color: #555;">Arrange postage between yourselves and share tracking when sent. Happy swapping!</p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;">
          <p style="color: #999; font-size: 12px;">Viele — fashion from emerging brands</p>
        </div>
      `,
    });

    console.log(`Swap accepted email sent to ${to}:`, result.data?.id);
    return result;
  } catch (error) {
    console.error('Failed to send swap email:', error);
    throw error;
  }
}

module.exports = {
  isEmailEnabled,
  sendWelcomeEmail,
  sendPasswordResetEmail,
  sendOrderConfirmationEmail,
  sendShippingUpdateEmail,
  sendNewProductEmail,
  sendInviteEmail,
  sendSwapAcceptedEmail,
  sendSellerOrderNotification,
  sendPayoutConfirmationEmail,
  sendReturnEmail,
  sendNewsletterWelcomeEmail,
};

// Newsletter 15% welcome code (Viele Official store)
async function sendNewsletterWelcomeEmail({ to, code, expiresAt }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Newsletter welcome to:', to, 'Code:', code);
    return { id: 'mock-newsletter-' + Date.now() };
  }
  const expiryText = expiresAt
    ? new Date(expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
    : null;
  try {
    const result = await resend.emails.send({
      from: `Viele <${FROM_EMAIL}>`,
      to,
      subject: 'Your 15% welcome code for Viele Official',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: #000; color: #fff; padding: 30px; text-align: center;">
            <h1 style="margin: 0; font-size: 28px; letter-spacing: 2px;">VIELE</h1>
          </div>
          <div style="padding: 40px 30px; text-align: center;">
            <h2 style="font-size: 24px; margin-bottom: 16px;">Welcome to Viele</h2>
            <p style="font-size: 16px; color: #333; line-height: 1.6;">
              Here's <strong>15% off</strong> your next order from the Viele Official store. Enter this code at checkout:
            </p>
            <div style="display: inline-block; border: 1px dashed #000; border-radius: 12px; padding: 16px 32px; margin: 24px 0; font-size: 26px; font-weight: bold; letter-spacing: 2px;">
              ${code}
            </div>
            ${expiryText ? `<p style="font-size: 13px; color: #999;">Valid until ${expiryText} · Single use · Viele Official store only</p>` : ''}
            <div style="margin-top: 28px;">
              <a href="${APP_URL}/store/viele-official" style="background: #000; color: #fff; padding: 14px 32px; text-decoration: none; border-radius: 30px; font-size: 15px; display: inline-block;">
                Shop Viele Official
              </a>
            </div>
          </div>
          <div style="background: #f5f5f5; padding: 20px 30px; text-align: center; font-size: 12px; color: #999;">
            <p>You're receiving this because you joined the Viele newsletter. Unsubscribe anytime by emailing ${process.env.SUPPORT_EMAIL || 'vielestoreonline@gmail.com'}.</p>
          </div>
        </div>
      `,
    });
    return result;
  } catch (error) {
    console.error('Failed to send newsletter welcome email:', error);
    return null;
  }
}

// Return lifecycle email (request / decision / tracking / receipt / refund / new message)
async function sendReturnEmail({ to, name, orderRef, event, body, ctaUrl }) {
  if (!resend) {
    console.log('[EMAIL MOCK] Return email to:', to, 'Event:', event, 'Order:', orderRef);
    return { id: 'mock-return-' + Date.now() };
  }

  const subject = `Return update for order #${orderRef}`;
  try {
    const result = await resend.emails.send({
      from: `Viele <${FROM_EMAIL}>`,
      to,
      subject,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: #000; color: #fff; padding: 30px; text-align: center;">
            <h1 style="margin: 0; font-size: 28px; letter-spacing: 2px;">VIELE</h1>
          </div>
          <div style="padding: 40px 30px;">
            <h2 style="font-size: 22px; margin-bottom: 16px;">Hi ${name || 'there'},</h2>
            <p style="font-size: 16px; color: #333; line-height: 1.6;">${body}</p>
            ${ctaUrl ? `<div style="text-align: center; margin: 28px 0;">
              <a href="${ctaUrl}" style="background: #000; color: #fff; padding: 14px 32px; text-decoration: none; border-radius: 30px; font-size: 15px; display: inline-block;">View Return</a>
            </div>` : ''}
            <p style="font-size: 13px; color: #999;">Order #${orderRef}</p>
          </div>
          <div style="background: #f5f5f5; padding: 20px 30px; text-align: center; font-size: 12px; color: #999;">
            <p>Viele Marketplace • Returns Support</p>
          </div>
        </div>
      `,
    });
    return result;
  } catch (error) {
    console.error('Failed to send return email:', error);
    return null;
  }
}
