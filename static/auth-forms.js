(function () {
    // A rendered page is a hint that another tab should verify its session.
    // The channel carries no account identity or authentication result.
    if (typeof BroadcastChannel === 'function') {
        const channel = new BroadcastChannel('vdl-account');
        channel.postMessage('check-session');
        channel.close();
    }

    for (const form of document.querySelectorAll('form[data-auth-submit]')) {
        const status = form.querySelector('[role="status"]');
        const button = form.querySelector('button[type="submit"]');
        const label = button.textContent;
        let pending = false;

        form.addEventListener('submit', event => {
            if (pending) {
                event.preventDefault();
                return;
            }
            if (event.defaultPrevented) return;
            pending = true;
            button.setAttribute('aria-disabled', 'true');
            if (status) button.textContent = status.textContent = form.dataset.authSubmit;
        });

        window.addEventListener('pageshow', event => {
            if (!event.persisted) return;
            pending = false;
            button.removeAttribute('aria-disabled');
            if (status) {
                button.textContent = label;
                status.textContent = '';
                for (const password of form.querySelectorAll('input[type="password"]')) password.value = '';
            }
        });
    }
})();
