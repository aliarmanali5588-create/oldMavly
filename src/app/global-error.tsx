"use client";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // Must include html and body tags as per Next.js docs
  // Show user-friendly error message for critical errors
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Error - Application</title>
        {/*
          The isolated global-error document does not render the root layout,
          so it carries its own copy of the official variable face. This is the
          only place the face is declared a second time, and only because this
          document is rendered outside the normal application shell.
        */}
        <style>{`
          @font-face {
            font-family: "Wix Madefor Text";
            src: url("/fonts/WixMadeforText-VariableFont_wght.ttf") format("truetype");
            font-style: normal;
            font-weight: 400 800;
            font-display: swap;
          }
          @font-face {
            font-family: "Wix Madefor Text";
            src: url("/fonts/WixMadeforText-Italic-VariableFont_wght.ttf") format("truetype");
            font-style: italic;
            font-weight: 400 800;
            font-display: swap;
          }
        `}</style>
      </head>
      <body style={{
        margin: 0,
        padding: 0,
        userSelect: "none",
        WebkitUserSelect: "none",
        fontFamily: '"Wix Madefor Text", sans-serif',
        background: 'linear-gradient(to bottom right, #ffffff, #f3f3f3)',
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}>
        <div style={{
          maxWidth: '500px',
          width: '90%',
          background: 'white',
          borderRadius: '12px',
          boxShadow: '0 4px 6px rgba(0, 0, 0, 0.1)',
          padding: '32px',
          textAlign: 'center'
        }}>
          <div style={{
            width: '64px',
            height: '64px',
            background: '#fee2e2',
            borderRadius: '50%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            margin: '0 auto 24px',
            fontSize: '32px'
          }}>
            ⚠️
          </div>

          <h1 style={{
            fontSize: '24px',
            fontWeight: '600',
            color: '#000000',
            marginBottom: '12px'
          }}>
            Something went wrong
          </h1>

          <p style={{
            fontSize: '16px',
            color: 'rgba(0, 0, 0, 0.62)',
            marginBottom: '24px',
            lineHeight: '1.5'
          }}>
            An error occurred. The error has been logged to the console. Please refresh the page to continue.
          </p>

          <button
            onClick={() => window.location.reload()}
            style={{
              background: 'var(--primary)',
              color: 'white',
              padding: '12px 24px',
              borderRadius: '8px',
              border: 'none',
              fontSize: '16px',
              fontWeight: '500',
              cursor: 'pointer',
              transition: 'background 0.2s',
              width: '100%'
            }}
            onMouseOver={(e) => (e.currentTarget.style.background = '#1f6fe0')}
            onMouseOut={(e) => (e.currentTarget.style.background = 'var(--primary)')}
          >
            Refresh Page
          </button>
        </div>
      </body>
    </html>
  );
}
