import { type AppDefinition } from "../app-definition";
import { createSpotifyAppWindow, SPOTIFY_APP_TITLE, SPOTIFY_SURFACE_ID, SPOTIFY_WINDOW_ID } from "./spotify-app";

const spotifyApp: AppDefinition = {
  appId: "spotify",
  title: SPOTIFY_APP_TITLE,
  // Not Spotify's own mark: its branding guidelines keep that out of other apps' icons.
  icon: "headphones",
  launch: (ctx) => ctx.launchInProcessApp(SPOTIFY_WINDOW_ID, SPOTIFY_SURFACE_ID, createSpotifyAppWindow),
};

export default spotifyApp;
