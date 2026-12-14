import { googleTagsSnippet } from "../src/google-tags";

export function GoogleTags() {
  return <script dangerouslySetInnerHTML={{ __html: googleTagsSnippet }} />;
}
