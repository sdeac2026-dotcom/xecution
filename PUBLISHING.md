# Publishing Xecution

## 1. Create the repository

Go to <https://github.com/new> and create a **public** repository named `xecution` with no initial files. A public repository is what makes GitHub Actions minutes free.

## 2. Push the code

```bash
npm run build            # verify everything compiles
./scripts/publish.sh     # pushes main to github.com/<you>/xecution
```

If your repository has another name, set `BASE_PATH=/<name>/` in `.github/workflows/deploy.yml` and `nightly.yml` before pushing (Vite uses it as the site base path).

## 3. Enable GitHub Pages

Repository → **Settings → Pages → Build and deployment → Source: GitHub Actions**. The deploy workflow also requests this automatically. The first deployment lands at `https://<you>.github.io/xecution/` within a minute or two of the push.

## 4. Start the cold path

**Actions → Nightly calibration → Run workflow.** It records candles into `data/candles`, validates every strategy out-of-sample, commits the results to `public/calibration`, and redeploys. Afterwards it runs every night at 02:00 UTC.

## Verifying the deployment

1. Open the Pages URL in a browser. The Dashboard shows *locked* with four onboarding steps.
2. *Connect* → choose **OKX** → *Run pre-flight*: all five checks should be green.
3. *Replay* → *Run replay*: a momentum backtest on live candles should render an equity curve.

## Repository settings worth setting

- **Settings → Actions → General → Workflow permissions:** read and write (the nightly workflow commits data).
- **Security → Code scanning:** optional, free for public repos.
- Add topics (`crypto`, `trading`, `typescript`, `binance`, `okx`, `github-pages`, `local-first`) so people can find it.
