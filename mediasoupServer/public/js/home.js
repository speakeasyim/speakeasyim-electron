// Home page JavaScript
const loading = document.getElementById('loading');
const authLinks = document.getElementById('authLinks');
const userInfo = document.getElementById('userInfo');
const userName = document.getElementById('userName');
const userEmail = document.getElementById('userEmail');
const logoutButton = document.getElementById('homeLogoutButton');

// Check authentication status
async function checkAuth() {
    try {
        const response = await fetch('/api/auth/get-session', {
            credentials: 'include'
        });
        
        if (response.ok) {
            const data = await response.json();
            if (data.session && data.user) {
                // User is authenticated
                loading.style.display = 'none';
                userInfo.style.display = 'block';
                userName.textContent = 'Name: ' + data.user.name;
                userEmail.textContent = 'Email: ' + data.user.email;
                
                // Store user info
                localStorage.setItem('user', JSON.stringify(data.user));
            } else {
                // Not authenticated
                showAuthLinks();
            }
        } else {
            // Not authenticated
            showAuthLinks();
        }
    } catch (error) {
        console.error('Auth check failed:', error);
        showAuthLinks();
    }
}

function showAuthLinks() {
    loading.style.display = 'none';
    authLinks.style.display = 'flex';
}

async function logout() {
    try {
        const response = await fetch('/api/auth/sign-out', {
            method: 'POST',
            credentials: 'include'
        });
        
        if (response.ok) {
            localStorage.removeItem('user');
            window.location.href = '/auth/login';
        }
    } catch (error) {
        console.error('Logout failed:', error);
    }
}

logoutButton?.addEventListener('click', () => {
    void logout();
});

// Check auth on page load
checkAuth();
