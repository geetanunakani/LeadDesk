# START HERE (Geeta's checklist)

1. MongoDB Atlas: free M0 cluster > Database Access: add a user with a strong password (URL-encode special characters in `MONGODB_URI`) > Network Access: allow `0.0.0.0/0` (needed because Vercel serverless functions use dynamic outbound IPs) > Connect > Drivers > copy the string.
2. Open `.env.local` and paste the string as MONGODB_URI (replace <password>). Paste your webhook.site URL too.
3. In this folder run:
   npm install
   npm test
   npm run dev
4. Open http://localhost:3000 and submit the form. Open http://localhost:3000/admin and log in with ADMIN_PASSWORD.
5. Mark a lead "qualified" and check webhook.site shows the POST.
6. Push to GitHub (.env.local is already git-ignored) > import in Vercel > add the 5 env vars > Deploy.
7. Fill in README (live link, repo link, Part 4 in your words, AI usage honestly), X1 hours, X2.
8. Email: live link + repo link + test admin password in the email body (not in the repo).
