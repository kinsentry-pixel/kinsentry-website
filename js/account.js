// KinSentry — Personal Dashboard (account.html) client logic
//
// Backed by /api/account/* endpoints, gated by the session cookie set on
// .kinsentry.com. If the cookie is missing or invalid, redirects to login.

(function () {
  const API = 'https://api.kinsentry.com';
  const EXT_ID = 'bipgibopdjmcbggbhpalgpbgiaaloede';
  const CHECKOUT_PLANS = new Set(['guardian_monthly', 'guardian_annual', 'family_monthly', 'family_annual']);

  // ── DOM refs ─────────────────────────────────────────────────────────────
  const loadingEl  = document.getElementById('loading-state');
  const viewEl     = document.getElementById('account-view');
  const restoreEl  = document.getElementById('restore-banner');

  // ── State ────────────────────────────────────────────────────────────────
  let CURRENT_USER = null;

  // ── Boot ─────────────────────────────────────────────────────────────────
  init().catch(err => {
    console.error('Account init failed:', err);
    showLoadingError();
  });

  async function init() {
    // Show restore banner if the URL says we just got restored
    const params = new URLSearchParams(location.search);
    const requestedTrial = params.get('trial') === 'guardian';
    const requestedPlan = CHECKOUT_PLANS.has(params.get('checkout'))
      ? params.get('checkout')
      : (!requestedTrial && CHECKOUT_PLANS.has(sessionStorage.getItem('ks_pending_checkout'))
        ? sessionStorage.getItem('ks_pending_checkout') : '');
    if (requestedPlan) sessionStorage.removeItem('ks_pending_checkout');
    if (requestedTrial) sessionStorage.removeItem('ks_pending_checkout');
    if (params.get('ks_restored') === '1' || params.get('restored') === '1') {
      restoreEl.classList.remove('hidden');
      // Clean the URL so refresh doesn't keep showing it
      history.replaceState({}, '', location.pathname + (location.hash || ''));
    }

    // Fetch the user
    const res = await fetch(`${API}/api/account/me`, { credentials: 'include' });
    if (res.status === 401) {
      // Not signed in — bounce to login
      const interval = params.get('interval') === 'monthly' ? 'monthly' : 'annual';
      const next = requestedPlan ? `/account.html?checkout=${encodeURIComponent(requestedPlan)}`
        : requestedTrial ? `/account.html?trial=guardian&interval=${interval}` : '/account';
      location.replace('/signup?mode=login&next=' + encodeURIComponent(next) +
        (requestedPlan ? '&checkout=' + encodeURIComponent(requestedPlan)
          : requestedTrial ? `&trial=guardian&interval=${interval}` : ''));
      return;
    }
    if (!res.ok) throw new Error('http_' + res.status);

    const data = await res.json();
    CURRENT_USER = data.user;

    // Reveal the page
    loadingEl.style.display = 'none';
    viewEl.style.display    = 'block';

    populateProfile();
    populateSubscription();
    const billingState = params.get('billing');
    if (billingState === 'success') {
      activateTab('subscription');
      showPaymentConfirmation(params.get('session_id'));
    }
    if (billingState === 'upgrade_success' || billingState === 'upgrade_sync_pending') {
      const notice = document.createElement('p');
      notice.className = 'alert ' + (billingState === 'upgrade_success' ? 'success' : 'info');
      notice.setAttribute('role', 'status');
      notice.textContent = billingState === 'upgrade_success'
        ? 'Your Guardian plan was upgraded to Family. Stripe applied the prorated charge to your saved payment method.'
        : 'Stripe accepted the Family upgrade. Your account plan is syncing; refresh shortly if it still shows Guardian.';
      document.getElementById('subscription-cta').prepend(notice);
    }
    if (requestedPlan) {
      // Guardian → Family upgrades require explicit consent after the server
      // previews the immediate proration. No subscription update happens here.
      activateTab('subscription');
      if (CURRENT_USER.tier === 'guardian' && requestedPlan.startsWith('family_')) {
        await confirmFamilyUpgrade(requestedPlan);
      } else {
        await startCheckout(requestedPlan);
      }
    } else if (requestedTrial) {
      activateTab('subscription');
      await activateGuardianTrial(params.get('interval') === 'monthly' ? 'monthly' : 'annual');
    }
    populateSecurity();
    populateDelete();
    wireTabs();
    wireSignOut();

    // Detect extension presence on this device + render the banner.
    // Fire-and-forget so the rest of the page renders immediately.
    renderExtensionBanner();

    // Open the requested tab if hash present
    const initialTab = (location.hash || '').replace('#', '');
    if (initialTab && ['profile','subscription','security','delete'].includes(initialTab)) {
      activateTab(initialTab);
    }
  }

  async function confirmFamilyUpgrade(plan) {
    const cta = document.getElementById('subscription-cta');
    cta.textContent = 'Calculating your prorated Family upgrade…';
    try {
      const res = await fetch(`${API}/api/billing/upgrade-preview`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan })
      });
      const quote = await res.json().catch(() => ({}));
      // Guardian access without a paid subscription: there is nothing to
      // prorate, so buy Family through the normal checkout.
      if (quote.error === 'no_subscription') return startCheckout(plan);
      if (!res.ok) throw new Error(quote.error || 'upgrade_quote_unavailable');
      showFamilyUpgradeConfirmation(plan, quote);
    } catch (err) {
      cta.textContent = '';
      const msg = document.createElement('p');
      msg.className = 'alert error';
      msg.setAttribute('role', 'alert');
      msg.textContent = err.message === 'billing_interval_change_not_supported'
        ? 'Choose Family with the same monthly or annual billing interval as your current Guardian plan.'
        : err.message === 'subscription_not_upgradeable'
        ? 'This Guardian subscription can’t be upgraded right now, and you were not charged. If a recent payment failed, open your account and update your card first, or contact support.'
        : 'We could not calculate the prorated Family upgrade. No change was made and you were not charged. Please try again.';
      cta.appendChild(msg);
      const back = document.createElement('a');
      back.className = 'btn'; back.href = '/#pricing'; back.textContent = 'Back to plans';
      cta.appendChild(back);
    }
  }

  function showFamilyUpgradeConfirmation(plan, quote) {
    const cta = document.getElementById('subscription-cta');
    cta.textContent = '';
    const card = document.createElement('section');
    card.className = 'upgrade-confirmation';
    card.setAttribute('aria-labelledby', 'upgrade-confirmation-title');
    const title = document.createElement('h3');
    title.id = 'upgrade-confirmation-title'; title.textContent = 'Review your Family upgrade';
    const explanation = document.createElement('p');
    explanation.textContent = 'Your unused Guardian time will be credited toward Family for the rest of your current billing period. Stripe will invoice the prorated difference now; your renewal date stays the same.';
    const amount = Number(quote.amount_due_now || 0);
    const currency = String(quote.currency || 'usd').toUpperCase();
    const formatted = new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount / 100);
    const due = document.createElement('div');
    due.className = 'upgrade-quote-row';
    const dueLabel = document.createElement('span'); dueLabel.textContent = amount > 0 ? 'Estimated charge today' : amount < 0 ? 'Credit applied today' : 'Due today';
    const dueValue = document.createElement('strong'); dueValue.textContent = amount < 0 ? formatted.replace('-', '−') : formatted;
    due.append(dueLabel, dueValue);
    const payment = quote.payment_method;
    const paymentRow = document.createElement('div');
    paymentRow.className = 'upgrade-quote-row';
    const paymentLabel = document.createElement('span'); paymentLabel.textContent = 'Payment method';
    const paymentValue = document.createElement('strong');
    paymentValue.textContent = payment?.type === 'card' && payment.brand && payment.last4
      ? `${payment.brand.charAt(0).toUpperCase()}${payment.brand.slice(1)} ···· ${payment.last4}`
      : payment?.type ? `Saved ${payment.type.replaceAll('_', ' ')}` : 'Card details unavailable';
    paymentRow.append(paymentLabel, paymentValue);
    const renewal = document.createElement('div');
    renewal.className = 'upgrade-quote-row';
    const renewalLabel = document.createElement('span'); renewalLabel.textContent = 'Family renewal';
    const renewalValue = document.createElement('strong');
    const renewalDate = quote.next_renewal ? new Date(Number(quote.next_renewal) * 1000).toLocaleDateString() : 'your current renewal date';
    const renewalAmount = quote.renewal_amount == null ? '' : new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(quote.renewal_amount / 100);
    renewalValue.textContent = `${renewalAmount}${quote.interval === 'year' ? ' / year' : ' / month'} · ${renewalDate}`;
    renewal.append(renewalLabel, renewalValue);
    const note = document.createElement('p');
    note.className = 'upgrade-quote-note';
    note.textContent = (quote.resumes_renewal
      ? 'Your Guardian plan is set to cancel. Upgrading turns automatic renewal back on. ' : '') + 'The amount above is Stripe’s proration preview. Confirm only if you agree to the immediate charge and Family renewal shown.';
    const actions = document.createElement('div'); actions.className = 'upgrade-confirm-actions';
    const cancel = document.createElement('a'); cancel.className = 'btn'; cancel.href = '/#pricing'; cancel.textContent = 'Cancel';
    const confirm = document.createElement('button'); confirm.type = 'button'; confirm.className = 'btn primary';
    confirm.textContent = amount > 0 ? 'Confirm upgrade & pay' : 'Confirm Family upgrade';
    confirm.addEventListener('click', () => {
      confirm.disabled = true;
      startCheckout(plan, quote.proration_date);
    }, { once: true });
    actions.append(cancel, confirm);
    card.append(title, explanation, due, paymentRow, renewal, note, actions);
    cta.appendChild(card);
  }
  async function startCheckout(plan, prorationDate) {
    const cta = document.getElementById('subscription-cta');
    cta.textContent = 'Opening secure Stripe checkout…';
    try {
      const idempotencyKey = crypto.randomUUID ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const res = await fetch(`${API}/api/billing/checkout`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ plan, ...(prorationDate ? { proration_date: prorationDate } : {}) })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'checkout_unavailable');
      if (data.upgraded) {
        location.replace(data.syncPending ? '/account.html?billing=upgrade_sync_pending#subscription' : '/account.html?billing=upgrade_success#subscription');
        return;
      }
      if (!data.url) throw new Error('checkout_unavailable');
      location.assign(data.url);
    } catch (err) {
      console.error('[KinSentry checkout]', err);
      cta.textContent = '';
      const msg = document.createElement('p');
      msg.className = 'alert error';
      msg.setAttribute('role', 'alert');
      const errors = {
        subscription_exists: 'This account already has a subscription, so you were not charged again. Refresh this page to see it, or contact support if you need to change plans.',
        billing_interval_change_not_supported: 'Choose Family with the same monthly or annual billing interval as your current Guardian plan to keep your renewal date.',
        subscription_not_upgradeable: 'This Guardian subscription cannot be upgraded right now. Please contact support.',
        upgrade_pending: 'Your Family upgrade is awaiting payment confirmation. Please retry shortly or contact support.',
        upgrade_quote_expired: 'Your price preview expired. Please review the updated amount before confirming again.',
        invalid_plan: 'This plan is not configured for checkout yet. Please contact support.',
        checkout_unavailable: 'Stripe could not start checkout. Please try again or contact support.'
      };
      msg.textContent = errors[err.message] || 'We could not open checkout. Please try again or contact support.';
      cta.appendChild(msg);
      const retry = document.createElement('a');
      retry.className = 'btn primary';
      retry.href = '/#pricing';
      retry.textContent = 'Back to plans';
      cta.appendChild(retry);
    }
  }

  function showPaymentConfirmation(sessionId) {
    const cta = document.getElementById('subscription-cta');
    const notice = document.createElement('p');
    notice.className = 'alert info';
    notice.setAttribute('role', 'status');
    notice.textContent = 'Checking your Stripe payment…';
    cta.prepend(notice);

    if (!sessionId) {
      notice.className = 'alert error';
      notice.textContent = 'We could not verify this payment. Refresh your account shortly, or contact support if your plan does not update.';
      return;
    }

    (async () => {
      try {
        const paymentRes = await fetch(`${API}/api/billing/checkout-session?session_id=${encodeURIComponent(sessionId)}`, {
          credentials: 'include',
          cache: 'no-store'
        });
        const payment = await paymentRes.json().catch(() => ({}));
        if (!paymentRes.ok || !payment.paid) throw new Error('payment_not_confirmed');
        history.replaceState({}, '', '/account#subscription');
      } catch (_) {
        notice.className = 'alert error';
        notice.textContent = 'We could not verify the payment yet. Refresh your account shortly, or contact support if you completed payment.';
        return;
      }

      notice.className = 'alert success';
      notice.textContent = 'Thank you! Your payment was successful. We are activating your KinSentry plan…';
      for (let attempt = 0; attempt < 15; attempt++) {
        try {
          const accountRes = await fetch(`${API}/api/account/me`, {
            credentials: 'include',
            cache: 'no-store'
          });
          if (accountRes.ok) {
            const account = await accountRes.json();
            if (account.user) CURRENT_USER = account.user;
            if (['guardian', 'family'].includes(CURRENT_USER?.tier)) {
              populateProfile();
              populateSubscription();
              notice.textContent = `Thank you! Your payment was successful, and your ${CURRENT_USER.tier === 'family' ? 'Family' : 'Guardian'} plan is active.`;
              return;
            }
          }
        } catch (_) {
          // Keep the verified payment notice visible while the plan sync retries.
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      notice.className = 'alert info';
      notice.textContent = 'Thank you! Your payment was successful. Your plan is still syncing and this page will update shortly.';
    })();
  }

  async function activateGuardianTrial(interval) {
    const cta = document.getElementById('subscription-cta');
    cta.textContent = 'Starting your free Guardian trial…';
    try {
      const res = await fetch(`${API}/api/account/trial`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        CURRENT_USER.tier = 'free_trial';
        CURRENT_USER.trialExpiry = data.trialExpiry;
        populateSubscription();
        const expiry = data.trialExpiry ? new Date(data.trialExpiry).toLocaleDateString() : '';
        cta.innerHTML = `<p role="status">Your 30-day Guardian trial is active${expiry ? ` until ${expiry}` : ''}. No payment or Stripe subscription was used.</p>`;
        return;
      }
      if (data.error === 'trial_already_used') {
        cta.innerHTML = '<p role="status">Your free Guardian trial has already been used. You can still subscribe to Guardian.</p>';
        const subscribe = document.createElement('a');
        subscribe.className = 'btn primary';
        subscribe.href = `/account.html?checkout=guardian_${interval}`;
        subscribe.textContent = 'Subscribe to Guardian';
        cta.appendChild(subscribe);
        return;
      }
      throw new Error(data.error || 'trial_unavailable');
    } catch (err) {
      cta.innerHTML = '<p class="alert error" role="alert">We could not start the Guardian trial. Please try again or contact support.</p>';
    }
  }

  function showLoadingError() {
    loadingEl.innerHTML =
      '<div class="alert error" style="display:inline-block;text-align:left;max-width:480px;">' +
        'Something went wrong loading your account. Please refresh the page. If the problem persists, ' +
        '<a href="/support" style="color:inherit;font-weight:500;text-decoration:underline;">contact support</a>.' +
      '</div>';
  }

  // ── Tabs ─────────────────────────────────────────────────────────────────
  function wireTabs() {
    document.querySelectorAll('.sidebar a[data-tab]').forEach(a => {
      a.addEventListener('click', e => {
        e.preventDefault();
        activateTab(a.dataset.tab);
      });
    });
  }
  function activateTab(name) {
    document.querySelectorAll('.sidebar a[data-tab]').forEach(a =>
      a.classList.toggle('active', a.dataset.tab === name)
    );
    document.querySelectorAll('.panel').forEach(p =>
      p.classList.toggle('active', p.id === 'panel-' + name)
    );
    history.replaceState({}, '', location.pathname + '#' + name);
  }

  // ── PROFILE ──────────────────────────────────────────────────────────────
  function populateProfile() {
    const u = CURRENT_USER;
    document.getElementById('account-greeting').textContent =
      `Welcome${u.name ? ', ' + u.name : ''}.`;

    document.getElementById('info-email').textContent = u.email;
    document.getElementById('info-auth').textContent =
      u.authProvider === 'google' ? 'Google' : 'Email & password';
    document.getElementById('info-created').textContent =
      u.createdAt ? formatDate(u.createdAt) : '—';

    document.getElementById('name-input').value = u.name || '';

    syncIdentityCard();

    document.getElementById('save-name-btn').addEventListener('click', saveName);
  }

  // Keep the sidebar identity card in sync with CURRENT_USER.
  function syncIdentityCard() {
    const u = CURRENT_USER;
    const display = u.name || u.email || '';
    document.getElementById('id-initial').textContent =
      (display.trim()[0] || '?');
    document.getElementById('id-name').textContent = u.name || 'Your account';
    document.getElementById('id-email').textContent = u.email || '';
  }

  async function saveName() {
    const name = document.getElementById('name-input').value.trim();
    const btn  = document.getElementById('save-name-btn');
    const alertEl = document.getElementById('profile-alert');

    if (!name) {
      showAlert(alertEl, 'error', 'Name cannot be empty.');
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Saving…';
    hideAlert(alertEl);

    try {
      const res = await fetch(`${API}/api/account/me`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAlert(alertEl, 'error', friendlyError(data.error));
        return;
      }
      CURRENT_USER.name = data.name || name;
      document.getElementById('account-greeting').textContent =
        `Welcome${CURRENT_USER.name ? ', ' + CURRENT_USER.name : ''}.`;
      syncIdentityCard();
      toast('Saved', 'success');
    } catch (err) {
      showAlert(alertEl, 'error', 'Network error. Please try again.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save changes';
    }
  }

  // ── SUBSCRIPTION ─────────────────────────────────────────────────────────
  function populateSubscription() {
    const u = CURRENT_USER;
    const pill = document.getElementById('tier-pill');
    const tierLabels = {
      free:       'Free',
      free_trial: 'Trial · Guardian',
      guardian:   'Guardian',
      family:     'Family'
    };
    pill.className = 'tier-badge ' + (u.tier || 'free');
    pill.textContent = tierLabels[u.tier] || u.tier || 'Free';

    const idPlan = document.getElementById('id-plan');
    if (idPlan) {
      idPlan.className = 'tier-badge ' + (u.tier || 'free');
      idPlan.textContent = tierLabels[u.tier] || u.tier || 'Free';
    }

    if (u.tier === 'free_trial' && u.trialExpiry) {
      document.getElementById('trial-row').style.display = 'flex';
      document.getElementById('trial-expiry').textContent = formatDate(u.trialExpiry);
    }

    const cta = document.getElementById('subscription-cta');
    if (u.tier === 'free' || u.tier === 'free_trial') {
      cta.innerHTML = `
        <p style="font-size:13px;color:var(--text-2);margin-bottom:12px;">
          Upgrade to Guardian or Family for unlimited blocking, scam-popup protection, and ad-free experience.
        </p>
        <a class="btn primary" href="/#pricing">View plans</a>
      `;
    } else {
      const billing = u.billing || {};
      const info = document.createElement('p');
      info.style.cssText = 'font-size:13px;color:var(--text-2);margin-bottom:14px;';
      info.textContent = `You're on the ${tierLabels[u.tier]} plan. Manage your payment method, invoices, or cancellation securely with Stripe.`;
      if (billing.cancelAtPeriodEnd && billing.currentPeriodEnd) {
        const endDate = new Date(billing.currentPeriodEnd).toLocaleDateString();
        info.textContent = `Your ${tierLabels[u.tier]} plan is set to end on ${endDate}. Your access remains available through the paid period.`;
      }
      const manage = document.createElement('button');
      manage.type = 'button';
      manage.className = 'btn primary';
      manage.textContent = 'Manage subscription & billing';
      manage.addEventListener('click', openBillingPortal);
      cta.replaceChildren(info, manage);
    }
  }

  async function openBillingPortal(event) {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = 'Opening secure billing...';
    try {
      const response = await fetch(`${API}/api/billing/portal`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' }, body: '{}'
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.url) throw new Error(data.error || 'billing_portal_unavailable');
      location.assign(data.url);
    } catch (error) {
      button.disabled = false;
      button.textContent = 'Manage subscription & billing';
      const notice = document.createElement('p');
      notice.className = 'alert error';
      notice.setAttribute('role', 'alert');
      notice.textContent = error.message === 'billing_account_not_found'
        ? 'We could not find a Stripe billing account for this subscription. Please contact support.'
        : 'We could not open secure billing. Please try again or contact support.';
      document.getElementById('subscription-cta').prepend(notice);
    }
  }

  // SECURITY
  function populateSecurity() {
    const u = CURRENT_USER;
    if (!u.hasPassword) {
      document.getElementById('security-google-notice').classList.remove('hidden');
      document.getElementById('security-form-wrap').style.display = 'none';
      return;
    }
    document.getElementById('change-pw-btn').addEventListener('click', changePassword);
  }

  async function changePassword() {
    const cur  = document.getElementById('cur-pw').value;
    const nw1  = document.getElementById('new-pw').value;
    const nw2  = document.getElementById('new-pw2').value;
    const btn  = document.getElementById('change-pw-btn');
    const alertEl = document.getElementById('security-alert');
    hideAlert(alertEl);

    if (!cur || !nw1 || !nw2) {
      showAlert(alertEl, 'error', 'Please fill in all fields.');
      return;
    }
    if (nw1.length < 8) {
      showAlert(alertEl, 'error', 'New password must be at least 8 characters.');
      return;
    }
    if (nw1 !== nw2) {
      showAlert(alertEl, 'error', 'New passwords do not match.');
      return;
    }
    if (cur === nw1) {
      showAlert(alertEl, 'error', 'New password must be different from the current one.');
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Updating…';

    try {
      const res = await fetch(`${API}/api/account/change-password`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: cur, newPassword: nw1 })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAlert(alertEl, 'error', friendlyError(data.error));
        return;
      }
      showAlert(alertEl, 'success', 'Password updated successfully.');
      document.getElementById('cur-pw').value = '';
      document.getElementById('new-pw').value = '';
      document.getElementById('new-pw2').value = '';
      toast('Password updated', 'success');
    } catch (err) {
      showAlert(alertEl, 'error', 'Network error. Please try again.');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Update password';
    }
  }

  // ── DELETE ───────────────────────────────────────────────────────────────
  function populateDelete() {
    const confirmInput = document.getElementById('confirm-email');
    const deleteBtn    = document.getElementById('delete-account-btn');
    confirmInput.placeholder = CURRENT_USER.email;

    // The field ships with `readonly` so the browser won't autofill it with the
    // signed-in user's email (which would defeat the type-to-confirm safeguard).
    // Lift readonly the moment the user interacts, and clear anything the
    // browser may have injected before that.
    const enableTyping = () => {
      if (confirmInput.hasAttribute('readonly')) {
        confirmInput.value = '';
        confirmInput.removeAttribute('readonly');
      }
    };
    confirmInput.addEventListener('focus', enableTyping);
    confirmInput.addEventListener('pointerdown', enableTyping);

    confirmInput.addEventListener('input', () => {
      const match = confirmInput.value.trim().toLowerCase() === CURRENT_USER.email.toLowerCase();
      deleteBtn.disabled = !match;
    });
    deleteBtn.addEventListener('click', deleteAccount);
  }

  async function deleteAccount() {
    const confirmEmail = document.getElementById('confirm-email').value.trim();
    const btn  = document.getElementById('delete-account-btn');
    const alertEl = document.getElementById('delete-alert');
    hideAlert(alertEl);

    if (confirmEmail.toLowerCase() !== CURRENT_USER.email.toLowerCase()) {
      showAlert(alertEl, 'error', 'Email does not match.');
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Deleting…';

    try {
      const res = await fetch(`${API}/api/account/delete`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmEmail })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAlert(alertEl, 'error', friendlyError(data.error));
        btn.disabled = false;
        btn.textContent = 'Delete my account';
        return;
      }
      // Redirect to deleted page
      location.replace('/account-deleted');
    } catch (err) {
      showAlert(alertEl, 'error', 'Network error. Please try again.');
      btn.disabled = false;
      btn.textContent = 'Delete my account';
    }
  }

  // ── Sign out + open dashboard ────────────────────────────────────────────
  function wireSignOut() {
    document.getElementById('sign-out-link').addEventListener('click', async e => {
      e.preventDefault();
      try {
        await fetch(`${API}/api/auth/logout`, { method: 'POST', credentials: 'include' });
      } catch (_) {}
      // Clear client-side cached identity so signup.html doesn't show the
      // "already signed in" success card on its next load.
      try {
        localStorage.removeItem('ks_user');
      } catch (_) {}
      location.replace('/signup?mode=login');
    });
  }
  async function openExtensionDashboard() {
    const tier = CURRENT_USER?.tier;
    const dashboardUrl = `chrome-extension://${EXT_ID}/dashboard/dashboard.html`;
    const fallbackUrl = dashboardUrl +
      (['free', 'free_trial', 'guardian'].includes(tier)
        ? `?ks_tier=${encodeURIComponent(tier)}${tier === 'free_trial' && CURRENT_USER.trialExpiry
          ? `&ks_trial_expiry=${encodeURIComponent(new Date(CURRENT_USER.trialExpiry).getTime())}` : ''}`
        : '');

    // Open a blank tab synchronously so Chrome treats the navigation as a
    // direct user action, then request a scoped account handoff from the API.
    const dashboardTab = window.open('about:blank', '_blank');
    const navigate = (url) => {
      if (dashboardTab && !dashboardTab.closed) {
        dashboardTab.location.replace(url);
      } else {
        window.open(url, '_blank');
      }
    };

    try {
      const response = await fetch(`${API}/api/account/extension-handoff`, {
        method: 'POST',
        credentials: 'include'
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ticket) throw new Error(data.error || 'handoff_unavailable');
      const legacyTier = ['free', 'free_trial', 'guardian'].includes(tier)
        ? `&ks_tier=${encodeURIComponent(tier)}${tier === 'free_trial' && CURRENT_USER.trialExpiry
          ? `&ks_trial_expiry=${encodeURIComponent(new Date(CURRENT_USER.trialExpiry).getTime())}` : ''}`
        : '';
      navigate(`${dashboardUrl}?ks_handoff=${encodeURIComponent(data.ticket)}${legacyTier}`);
    } catch (_) {
      // Keep the existing tier handoff as a fallback if the API is unavailable
      // or the account is using an older extension version.
      navigate(fallbackUrl);
    }
  }

  // ── Extension detection + banner ─────────────────────────────────────────
  // Probe for the extension by loading its packaged icon. Works only on
  // Chromium-based browsers where the extension is installed.
  function detectExtension() {
    return new Promise(resolve => {
      const img = new Image();
      let done = false;
      const finish = (val) => { if (!done) { done = true; resolve(val); } };
      img.onload  = () => finish(true);
      img.onerror = () => finish(false);
      img.src = `chrome-extension://${EXT_ID}/icons/icon-16.png?_=${Date.now()}`;
      setTimeout(() => finish(false), 1500);
    });
  }

  // Someone who signed in on the website may have an extension without a session
  // of its own, which stops it saving the family alert email. Offer it a one-time
  // ticket; the extension ignores it unless this same account needs one.
  async function offerExtensionSession() {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
    try {
      const res = await fetch(`${API}/api/account/extension-handoff`, {
        method: 'POST', credentials: 'include'
      });
      if (!res.ok) return;
      const { ticket } = await res.json();
      chrome.runtime.sendMessage(EXT_ID, {
        type: 'KINSENTRY_SESSION_TICKET', email: CURRENT_USER.email, ticket
      }, () => { if (chrome.runtime.lastError) {} });
    } catch (_) {}
  }

  async function renderExtensionBanner() {
    const banner    = document.getElementById('ext-banner');
    const titleEl   = document.getElementById('ext-banner-title');
    const subEl     = document.getElementById('ext-banner-sub');
    const actionsEl = document.getElementById('ext-banner-actions');
    if (!banner) return;

    banner.classList.remove('hidden');

    const tier = CURRENT_USER?.tier;

    // Family-tier admins manage their household from family.html and never
    // install the extension on this device — so skip extension detection
    // entirely and show a link to the Family dashboard instead.
    if (tier === 'family') {
      banner.classList.remove('install');
      banner.classList.add('active');
      titleEl.textContent = 'Manage your family\u2019s protection.';
      subEl.textContent   =
        'Add member devices, generate invite codes, and review activity ' +
        'from your Family dashboard. To protect this computer too, sign out of the ' +
        'KinSentry extension here and activate it with one of your invite codes.';
      actionsEl.innerHTML = '';
      const familyLink = document.createElement('a');
      familyLink.className   = 'btn primary';
      familyLink.href        = '/family';
      familyLink.textContent = 'View & control your family settings';
      actionsEl.appendChild(familyLink);
      return;
    }

    const installed   = await detectExtension();
    const monitorTier = (tier === 'guardian');

    if (installed) {
      offerExtensionSession();
      banner.classList.remove('install');
      banner.classList.add('active');
      titleEl.textContent = 'Your extension is active on this device.';
      subEl.textContent   = monitorTier
        ? 'Open the dashboard to see your protection status and any activity on linked devices.'
        : 'Open the dashboard to see your protection status.';
      actionsEl.innerHTML = '';
      const openBtn = document.createElement('button');
      openBtn.className   = 'btn primary';
      openBtn.textContent = 'Open dashboard';
      openBtn.addEventListener('click', openExtensionDashboard);
      actionsEl.appendChild(openBtn);
    } else {
      banner.classList.remove('active');
      banner.classList.add('install');
      titleEl.textContent = 'Install KinSentry on this device.';
      subEl.textContent   = monitorTier
        ? 'The extension is required to open your dashboard, including monitoring linked family devices from here.'
        : 'The extension protects you from scam pages and remote-support sites, and is required to open your dashboard.';
      actionsEl.innerHTML = '';
      const installLink = document.createElement('a');
      installLink.className   = 'btn primary';
      installLink.target      = '_blank';
      installLink.rel         = 'noopener';
      installLink.href        = 'https://chromewebstore.google.com/detail/' + EXT_ID;
      installLink.textContent = 'Add to Chrome — Free';
      actionsEl.appendChild(installLink);
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────
  function formatDate(s) {
    try {
      const d = new Date(s);
      return d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
    } catch { return s; }
  }
  function showAlert(el, kind, msg) {
    el.className = 'alert ' + kind;
    el.textContent = msg;
    el.classList.remove('hidden');
  }
  function hideAlert(el) {
    el.classList.add('hidden');
  }
  function toast(msg, kind) {
    const stack = document.getElementById('toast-stack');
    const t = document.createElement('div');
    t.className = 'toast ' + (kind || 'info');
    t.textContent = msg;
    stack.appendChild(t);
    setTimeout(() => {
      t.style.transition = 'opacity 0.2s';
      t.style.opacity = '0';
      setTimeout(() => t.remove(), 220);
    }, 3000);
  }
  function friendlyError(code) {
    const map = {
      not_authenticated:         'Your session has expired. Please sign in again.',
      name_required:             'Name cannot be empty.',
      name_too_long:             'Name is too long.',
      missing_fields:            'Please fill in all fields.',
      fields_required:           'Please fill in all fields.',
      password_too_short:        'New password must be at least 8 characters.',
      new_password_too_short:    'New password must be at least 8 characters.',
      incorrect_current_password:'Current password is incorrect.',
      current_password_incorrect:'Current password is incorrect.',
      same_as_old:               'New password must be different from the current one.',
      new_password_same_as_old:  'New password must be different from the current one.',
      google_only_account:       'This account uses Google sign-in. Use the password reset flow to set one.',
      google_account_no_password:'This account uses Google sign-in. Use the password reset flow to set one.',
      email_confirmation_mismatch:'Email does not match.',
      billing_check_failed:         'We could not check your subscription. No account changes were made. Please try again.',
      billing_cancellation_failed: 'We could not schedule subscription cancellation, so your account was not deleted. Please try again or contact support.',
      db_error:                  'Something went wrong. Please try again.',
    };
    return map[code] || 'Something went wrong. Please try again.';
  }
})();
