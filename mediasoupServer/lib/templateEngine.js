import { readFile } from 'fs/promises';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Cache for templates
const templateCache = new Map();

export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function escapeAttribute(value) {
    return escapeHtml(value).replace(/`/g, '&#96;');
}

/**
 * Read and cache a template file
 * @param {string} templateName - Name of the template file (without .html extension)
 * @returns {Promise<string>} The template content
 */
export async function getTemplate(templateName) {
    // Check cache first
    if (templateCache.has(templateName)) {
        return templateCache.get(templateName);
    }
    
    const templatePath = join(__dirname, '..', 'templates', `${templateName}.html`);
    
    try {
        const content = await readFile(templatePath, 'utf-8');
        // Cache the template for future use
        templateCache.set(templateName, content);
        return content;
    } catch (error) {
        console.error(`Failed to read template ${templateName}:`, error);
        throw new Error(`Template ${templateName} not found`);
    }
}

/**
 * Render a template with replacements
 * @param {string} template - The template content
 * @param {Object} replacements - Key-value pairs for replacements
 * @returns {string} The rendered template
 */
export function renderTemplate(template, replacements = {}) {
    let rendered = template;
    
    for (const [key, value] of Object.entries(replacements)) {
        const regex = new RegExp(`{{${key}}}`, 'g');
        rendered = rendered.replace(regex, value);
    }
    
    return rendered;
}

/**
 * Get and render a template in one call
 * @param {string} templateName - Name of the template file
 * @param {Object} replacements - Key-value pairs for replacements
 * @returns {Promise<string>} The rendered template
 */
export async function renderTemplateFile(templateName, replacements = {}) {
    const template = await getTemplate(templateName);
    return renderTemplate(template, replacements);
}

// Special handler for reset password template which needs conditional content
export async function renderResetPasswordTemplate(token) {
    const template = await getTemplate('reset-password');

    const normalizedToken = typeof token === 'string' ? token : '';
    const tokenContent = normalizedToken ? `
        <h1>Reset Password</h1>
        <div id="error" class="error"></div>
        <div id="success" class="success"></div>
        <form id="resetPasswordForm">
            <input type="hidden" id="resetToken" value="${escapeAttribute(normalizedToken)}">
            <div class="form-group">
                <label for="password">New Password</label>
                <input type="password" id="password" name="password" required minlength="8">
                <div class="password-requirements">
                    Minimum 8 characters
                </div>
            </div>
            <div class="form-group">
                <label for="confirmPassword">Confirm Password</label>
                <input type="password" id="confirmPassword" name="confirmPassword" required>
            </div>
            <button type="submit" id="submitBtn">Reset Password</button>
        </form>
        <div class="link">
            <a href="/auth/login">Back to login</a>
        </div>
        ` : `
        <h1>Invalid Reset Link</h1>
        <p class="no-token">This password reset link is invalid or has expired.</p>
        <div class="link">
            <a href="/auth/forgot-password">Request a new reset link</a>
        </div>
        `;

    return renderTemplate(template, {
        TOKEN_CONTENT: tokenContent
    });
}
