param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$CertificateFile,
    [Parameter(Mandatory)][string]$Publisher
)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
$certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new(
    $CertificateFile, $env:WINDOWS_CERTIFICATE_PASSWORD)
try {
    if (-not $certificate.HasPrivateKey -or $certificate.Subject -cne $Publisher) {
        throw 'The code signing certificate does not match the required release publisher.'
    }
    $null = Set-AuthenticodeSignature -LiteralPath $Installer -Certificate $certificate -HashAlgorithm SHA256
    $signature = Get-AuthenticodeSignature -LiteralPath $Installer
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -cne $Publisher) {
        throw 'The signed Windows server installer failed publisher verification.'
    }
} finally {
    $certificate.Dispose()
}
