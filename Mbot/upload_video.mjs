console.log("Starting upload...");
import { google } from "googleapis";
import { OAuth2Client } from "google-auth-library";
import fs from "fs";
import path from "path";

const CLIENT_ID = process.env.YT_CLIENT_ID || "YOUR_CLIENT_ID";
const CLIENT_SECRET = process.env.YT_CLIENT_SECRET || "YOUR_CLIENT_SECRET";
const REFRESH_TOKEN = process.env.YT_REFRESH_TOKEN || "YOUR_REFRESH_TOKEN";

const VIDEO_FILE_PATH = path.resolve("./sia_single_screen_yt.mp4");
const VIDEO_TITLE = "Daily Update";
const FIXED_DESCRIPTION = [
  "https://t.me/Lordfy_DataScience 2DLord SIA ခန့်မှန်းချက်လာပါပီ။ Disclaimer: For entertainment and educational purposes only. We do not recommend gambling, betting, or any related activities. Market figures and statistical analysis shown are for informational reference only. #2D3D #2Dlive #2Dresult #နေ့တိုက် #2d #3d #2d3d #ပေါက်ပီ #2d5d #2dlive #3d #2dmyanmar #2DLord #2d3dmyanmar #2dတွက်နည်း #2dformula #2dthai #၂လုံး #၂လုံးထီ #2dထွက်ဂဏန်း #2dresult #2dresulttoday #2dtoday #ဝမ်းချိန်း #နေ့တိုက် #၂လုံး #နှစ်လုံး #2dအလွယ်တွက်နည်း #အလွယ်ကူဆုံး2dတွက်နည်း #2d3dthailottery",
  "",
  "Follow for more updates.",
].join("\n");
const VIDEO_TAGS = ["update", "news"];
const CATEGORY_ID = "22"; // People & Blogs
const PRIVACY_STATUS = "private"; // "private" | "unlisted" | "public"

if (!fs.existsSync(VIDEO_FILE_PATH)) {
  console.error("Video file not found:", VIDEO_FILE_PATH);
  process.exit(1);
}

const oAuth2Client = new OAuth2Client(
  CLIENT_ID,
  CLIENT_SECRET,
  "urn:ietf:wg:oauth:2.0:oob"
);

oAuth2Client.setCredentials({
  refresh_token: REFRESH_TOKEN,
});

const youtube = google.youtube({
  version: "v3",
  auth: oAuth2Client,
});

async function uploadVideo() {
  const fileSize = fs.statSync(VIDEO_FILE_PATH).size;
  let uploadedBytes = 0;

  const res = await youtube.videos.insert(
    {
      part: ["snippet", "status"],
      requestBody: {
        snippet: {
          title: VIDEO_TITLE,
          description: FIXED_DESCRIPTION,
          tags: VIDEO_TAGS,
          categoryId: CATEGORY_ID,
        },
        status: {
          privacyStatus: PRIVACY_STATUS,
        },
      },
      media: {
        body: fs.createReadStream(VIDEO_FILE_PATH),
      },
    },
    {
      onUploadProgress: (evt) => {
        uploadedBytes = evt.bytesRead;
        const percent = ((uploadedBytes / fileSize) * 100).toFixed(1);
        process.stdout.write(`\rUploading: ${percent}%`);
      },
    }
  );

  console.log("\nUpload Complete!");
  console.log("Video ID:", res.data.id);
  console.log("Watch URL:", `https://youtu.be/${res.data.id}`);
}

uploadVideo().catch((err) => {
  console.error("\nUpload failed:", err?.response?.data || err);
  process.exit(1);
});
