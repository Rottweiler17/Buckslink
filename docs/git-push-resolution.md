# Git Push Issue Resolution

**Error Encountered:**
```text
error: src refspec main does not match any
error: failed to push some refs to 'https://github.com/Rottweiler17/Buckslink.git'
```

---

## Cause

When `git commit -m "first commit"` was run, no files had been staged using `git add`. Because no files were staged, Git did not create an initial commit. Without any commits, the `main` branch does not exist yet as a reference, causing `git push -u origin main` to fail.

Additionally, `.gitignore` has been updated to properly ignore `.npm-cache/` and `**/.next/` so unnecessary build cache files are not pushed to GitHub.

---

## Solution Commands

Run the following commands in your terminal:

```powershell
# 1. Stage all project files
git add .

# 2. Create the first commit
git commit -m "Initial commit: BucksLink read-only observatory and dashboard"

# 3. Ensure branch is main
git branch -M main

# 4. Push to remote
git push -u origin main
```
