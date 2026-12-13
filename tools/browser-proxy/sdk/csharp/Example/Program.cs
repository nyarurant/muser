using var client = MuseProxy.Muse.CreateClient();
var r = await client.GetAsync("https://api.ipify.org?format=json");
Console.WriteLine($"HttpClient {(int)r.StatusCode} {await r.Content.ReadAsStringAsync()}");
